package bench.social.config;

import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import io.lettuce.core.ClientOptions;
import io.lettuce.core.RedisClient;
import io.lettuce.core.RedisURI;
import io.lettuce.core.SocketOptions;
import io.lettuce.core.TimeoutOptions;
import io.lettuce.core.api.StatefulRedisConnection;
import io.lettuce.core.codec.ByteArrayCodec;
import io.lettuce.core.codec.RedisCodec;
import io.lettuce.core.codec.StringCodec;
import io.minio.MinioClient;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.TimeUnit;
import okhttp3.ConnectionPool;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class InfraConfig {

    private static final Logger log = LoggerFactory.getLogger(InfraConfig.class);
    static final long STARTUP_RETRY_MS = 60_000;

    @Bean
    AppEnv appEnv() {
        return AppEnv.fromEnvironment();
    }

    @Bean(destroyMethod = "close")
    HikariDataSource dataSource(AppEnv env) {
        HikariConfig c = new HikariConfig();
        c.setPoolName("db");
        c.setJdbcUrl(env.jdbcUrl());
        c.setUsername(env.dbUser());
        c.setPassword(env.dbPassword());
        c.setMaximumPoolSize(env.dbPoolMax());
        c.setMinimumIdle(env.dbPoolMax());
        c.setConnectionTimeout(30_000);
        c.setValidationTimeout(5_000);
        // Positive value = keep trying to get the first connection for up to 60 s (SPEC §1).
        c.setInitializationFailTimeout(STARTUP_RETRY_MS);
        c.addDataSourceProperty("reWriteBatchedInserts", "true");
        c.addDataSourceProperty("tcpKeepAlive", "true");
        c.addDataSourceProperty("ApplicationName", "social-java");
        // Statement timeout <= 30 s (SPEC §9), also set server side.
        c.addDataSourceProperty("options", "-c statement_timeout=30000");
        return new HikariDataSource(c);
    }

    @Bean(destroyMethod = "shutdown")
    RedisClient redisClient(AppEnv env) {
        RedisURI uri = RedisURI.create(env.redisUrl());
        uri.setTimeout(Duration.ofSeconds(2));
        RedisClient client = RedisClient.create(uri);
        client.setOptions(ClientOptions.builder()
                .autoReconnect(true)
                .disconnectedBehavior(ClientOptions.DisconnectedBehavior.REJECT_COMMANDS)
                .socketOptions(SocketOptions.builder().connectTimeout(Duration.ofSeconds(2)).keepAlive(true).build())
                .timeoutOptions(TimeoutOptions.enabled(Duration.ofSeconds(2)))
                .build());
        return client;
    }

    @Bean(destroyMethod = "close")
    StatefulRedisConnection<String, byte[]> redisConnection(RedisClient client) throws InterruptedException {
        long deadline = System.currentTimeMillis() + STARTUP_RETRY_MS;
        // One shared, thread-safe, auto-pipelining connection. Values are raw bytes (cached JSON bodies).
        RedisCodec<String, byte[]> codec = RedisCodec.of(StringCodec.UTF8, ByteArrayCodec.INSTANCE);
        while (true) {
            try {
                StatefulRedisConnection<String, byte[]> conn = client.connect(codec);
                conn.sync().ping();
                return conn;
            } catch (RuntimeException e) {
                if (System.currentTimeMillis() > deadline) {
                    throw new IllegalStateException("cannot connect to Redis", e);
                }
                log.warn("redis not ready: {}", e.getMessage());
                Thread.sleep(1000);
            }
        }
    }

    @Bean
    MinioClient minioClient(AppEnv env) {
        OkHttpClient http = new OkHttpClient.Builder()
                .protocols(List.of(Protocol.HTTP_1_1))
                .connectTimeout(5, TimeUnit.SECONDS)
                .readTimeout(30, TimeUnit.SECONDS)
                .writeTimeout(30, TimeUnit.SECONDS)
                .callTimeout(60, TimeUnit.SECONDS)
                .connectionPool(new ConnectionPool(64, 5, TimeUnit.MINUTES))
                .retryOnConnectionFailure(true)
                .build();
        return MinioClient.builder()
                .endpoint(env.s3Endpoint())
                .credentials(env.s3AccessKey(), env.s3SecretKey())
                .region(env.s3Region())
                .httpClient(http)
                .build();
    }

    @Bean(destroyMethod = "close")
    CpuPool cpuPool() {
        return new CpuPool(Math.max(2, Runtime.getRuntime().availableProcessors()));
    }
}
