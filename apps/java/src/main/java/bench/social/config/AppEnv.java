package bench.social.config;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;

/**
 * Runtime configuration. Read only from environment variables (SPEC §1); fails fast when a
 * required variable is missing.
 */
public record AppEnv(
        String jdbcUrl,
        String dbUser,
        String dbPassword,
        int dbPoolMax,
        String redisUrl,
        String s3Endpoint,
        String s3AccessKey,
        String s3SecretKey,
        String s3Bucket,
        String s3Region,
        String jwtSecret) {

    public static AppEnv fromEnvironment() {
        String databaseUrl = required("DATABASE_URL");
        String redisUrl = required("REDIS_URL");
        String s3Endpoint = required("S3_ENDPOINT");
        String s3AccessKey = required("S3_ACCESS_KEY");
        String s3SecretKey = required("S3_SECRET_KEY");
        String s3Bucket = required("S3_BUCKET");
        String jwtSecret = required("JWT_SECRET");
        String s3Region = optional("S3_REGION", "us-east-1");
        int poolMax;
        try {
            poolMax = Integer.parseInt(optional("DB_POOL_MAX", "20"));
        } catch (NumberFormatException e) {
            throw new IllegalStateException("DB_POOL_MAX must be an integer");
        }
        if (poolMax < 1) {
            throw new IllegalStateException("DB_POOL_MAX must be >= 1");
        }

        URI uri;
        try {
            uri = URI.create(databaseUrl);
        } catch (IllegalArgumentException e) {
            throw new IllegalStateException("DATABASE_URL is not a valid URL");
        }
        String scheme = uri.getScheme();
        if (!"postgres".equals(scheme) && !"postgresql".equals(scheme)) {
            throw new IllegalStateException("DATABASE_URL must start with postgres://");
        }
        if (uri.getHost() == null || uri.getPath() == null || uri.getPath().length() < 2) {
            throw new IllegalStateException("DATABASE_URL must contain a host and a database name");
        }
        String user = null;
        String password = null;
        String userInfo = uri.getRawUserInfo();
        if (userInfo != null) {
            int colon = userInfo.indexOf(':');
            if (colon >= 0) {
                user = decode(userInfo.substring(0, colon));
                password = decode(userInfo.substring(colon + 1));
            } else {
                user = decode(userInfo);
            }
        }
        int port = uri.getPort() > 0 ? uri.getPort() : 5432;
        String jdbcUrl = "jdbc:postgresql://" + uri.getHost() + ":" + port + uri.getRawPath();

        return new AppEnv(jdbcUrl, user, password, poolMax, redisUrl, s3Endpoint, s3AccessKey,
                s3SecretKey, s3Bucket, s3Region, jwtSecret);
    }

    private static String decode(String s) {
        return URLDecoder.decode(s, StandardCharsets.UTF_8);
    }

    private static String required(String name) {
        String v = System.getenv(name);
        if (v == null || v.isBlank()) {
            throw new IllegalStateException("missing required environment variable " + name);
        }
        return v;
    }

    private static String optional(String name, String def) {
        String v = System.getenv(name);
        return v == null || v.isBlank() ? def : v;
    }
}
