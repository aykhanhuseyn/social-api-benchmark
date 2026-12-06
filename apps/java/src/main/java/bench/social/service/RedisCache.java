package bench.social.service;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.lettuce.core.api.StatefulRedisConnection;
import io.lettuce.core.api.sync.RedisCommands;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Supplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Component;

/**
 * Redis cache-aside (SPEC §6) and the login rate limit. The cached value is the exact JSON body.
 * Redis failures fail open: the body comes from the DB with {@code X-Cache: MISS}.
 */
@Component
public class RedisCache {

    private static final Logger log = LoggerFactory.getLogger(RedisCache.class);

    private final RedisCommands<String, byte[]> redis;
    private final ObjectMapper mapper;
    /**
     * SPEC §6 single-flight: the recomputation in progress per cache key. An entry lives only while
     * its flight runs (removed in {@code finally}); it is coordination, not a cache.
     */
    private final ConcurrentHashMap<String, CompletableFuture<byte[]>> inFlight = new ConcurrentHashMap<>();

    public RedisCache(StatefulRedisConnection<String, byte[]> conn, ObjectMapper mapper) {
        this.redis = conn.sync();
        this.mapper = mapper;
    }

    /**
     * Returns the cached body (HIT) or computes it with {@code loader}, stores it with the TTL and
     * returns it (MISS). An exception from the loader (for example 404) is not cached.
     *
     * <p>Single-flight (SPEC §6): on a miss, the first request for a key becomes the owner and runs
     * the loader on its own virtual thread; requests that miss the same key meanwhile wait for the
     * owner's result (also MISS) or its error, without running the query. The entry is removed
     * when the flight ends, so a later miss (or an error) starts a new flight.
     */
    public ResponseEntity<byte[]> cached(String key, long ttlSeconds, Supplier<Object> loader) {
        byte[] hit = null;
        try {
            hit = redis.get(key);
        } catch (RuntimeException e) {
            log.error("redis GET {} failed: {}", key, e.toString());
        }
        if (hit != null) {
            return json(hit, "HIT");
        }
        CompletableFuture<byte[]> mine = new CompletableFuture<>();
        CompletableFuture<byte[]> running = inFlight.putIfAbsent(key, mine);
        if (running != null) {
            return json(await(running), "MISS");
        }
        try {
            byte[] body;
            try {
                body = mapper.writeValueAsBytes(loader.get());
            } catch (JsonProcessingException e) {
                IllegalStateException ex = new IllegalStateException(e);
                mine.completeExceptionally(ex);
                throw ex;
            } catch (RuntimeException | Error e) {
                mine.completeExceptionally(e);
                throw e;
            }
            mine.complete(body); // waiters can answer now
            try {
                redis.setex(key, ttlSeconds, body);
            } catch (RuntimeException e) {
                log.error("redis SETEX {} failed: {}", key, e.toString());
            }
            return json(body, "MISS");
        } finally {
            // After SETEX: a request that misses later either finds the value in Redis or starts a new flight.
            inFlight.remove(key, mine);
        }
    }

    /** Waits for another request's flight (a parked virtual thread, no carrier held). */
    private static byte[] await(CompletableFuture<byte[]> flight) {
        try {
            return flight.join();
        } catch (CompletionException e) {
            Throwable c = e.getCause();
            if (c instanceof RuntimeException re) {
                throw re; // for example ApiException 404: same status as the owner
            }
            if (c instanceof Error err) {
                throw err;
            }
            throw new IllegalStateException(c);
        }
    }

    public void invalidate(String key) {
        try {
            redis.del(key);
        } catch (RuntimeException e) {
            log.error("redis DEL {} failed: {}", key, e.toString());
        }
    }

    /**
     * SPEC §4 login rate limit: INCR, EXPIRE 60 on the first hit, deny when the counter is above 10.
     * Fails open if Redis is down.
     */
    public boolean allowLogin(String usernameLower) {
        String key = "rl:login:" + usernameLower;
        try {
            long n = redis.incr(key);
            if (n == 1) {
                redis.expire(key, 60);
            }
            return n <= 10;
        } catch (RuntimeException e) {
            log.error("redis rate limit failed: {}", e.toString());
            return true;
        }
    }

    public boolean ping() {
        try {
            return "PONG".equalsIgnoreCase(redis.ping());
        } catch (RuntimeException e) {
            return false;
        }
    }

    private static ResponseEntity<byte[]> json(byte[] body, String cache) {
        return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).header("X-Cache", cache).body(body);
    }
}
