/** Redis (Bun RedisClient): cache-aside helpers (SPEC §6) and the login rate limit. Fail open. */
import { RedisClient } from "bun";
import { config } from "./config.ts";
import { rawJson } from "./http.ts";

export const redis = new RedisClient(config.redisUrl, {
  connectionTimeout: 5000,
  autoReconnect: true,
  maxRetries: 1_000_000,
  // Reject commands at once while disconnected, so the app fails open fast.
  enableOfflineQueue: false,
  enableAutoPipelining: true,
});

let reconnecting = false;
function onRedisError(err: unknown): void {
  if (!redis.connected && !reconnecting) {
    reconnecting = true;
    redis
      .connect()
      .catch(() => {})
      .finally(() => {
        reconnecting = false;
      });
  } else if (redis.connected) {
    console.error("redis error:", err instanceof Error ? err.message : err);
  }
}

const CMD_TIMEOUT_MS = 1000;

/** Bounds a Redis command so a hung (but connected) Redis cannot stall requests: fail open. */
function bounded<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("redis command timeout")), CMD_TIMEOUT_MS);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export async function waitForRedis(deadline: number): Promise<void> {
  for (;;) {
    try {
      if (!redis.connected) await redis.connect();
      await redis.ping();
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await Bun.sleep(1000);
    }
  }
}

export async function cacheGet(key: string): Promise<string | null> {
  try {
    return await bounded(redis.get(key));
  } catch (err) {
    onRedisError(err);
    return null;
  }
}

/** Fire-and-forget SET with TTL; errors are ignored (fail open). */
export function cacheSet(key: string, value: string, ttlSeconds: number): void {
  redis.set(key, value, "EX", ttlSeconds).catch(onRedisError);
}

export async function cacheDel(key: string): Promise<void> {
  try {
    await bounded(redis.del(key));
  } catch (err) {
    onRedisError(err);
  }
}

/**
 * Single-flight (SPEC §6 v1.1): recomputations in progress in this process, by cache key. Concurrent
 * misses for the same key await the same promise instead of running the query again. An entry is
 * removed as soon as its flight settles, so nothing (no value, no error) is kept after it ends.
 */
const inflight = new Map<string, Promise<string>>();

function flight(key: string, ttlSeconds: number, load: () => Promise<unknown>): Promise<string> {
  const running = inflight.get(key);
  if (running !== undefined) return running;
  const p = (async () => {
    const body = JSON.stringify(await load());
    cacheSet(key, body, ttlSeconds);
    return body;
  })();
  inflight.set(key, p);
  // Remove when settled (the rejection is handled here and by every awaiting request).
  const done = (): void => {
    if (inflight.get(key) === p) inflight.delete(key);
  };
  p.then(done, done);
  return p;
}

/**
 * Cache-aside for a JSON endpoint. `load` returns the response object, or throws an HttpError
 * (errors are not cached). The cached value is the exact JSON body. On a miss, at most one `load`
 * per key runs at a time in this process; requests that wait on it also answer `X-Cache: MISS`.
 */
export async function cached(key: string, ttlSeconds: number, load: () => Promise<unknown>): Promise<Response> {
  const hit = await cacheGet(key);
  if (hit !== null) return rawJson(hit, "HIT");
  return rawJson(await flight(key, ttlSeconds, load), "MISS");
}

/** Login rate limit: INCR, EXPIRE 60 on first hit; true when over the limit (> 10). Fails open. */
export async function loginRateLimited(usernameLower: string): Promise<boolean> {
  const key = `rl:login:${usernameLower}`;
  try {
    const n = await bounded(redis.incr(key));
    if (n === 1) await bounded(redis.expire(key, 60));
    return n > 10;
  } catch (err) {
    onRedisError(err);
    return false;
  }
}

export async function pingRedis(): Promise<boolean> {
  try {
    return (await bounded(redis.ping())) === "PONG";
  } catch {
    return false;
  }
}
