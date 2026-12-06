namespace SocialApi.Config;

/// <summary>Configuration read only from environment variables (SPEC §1).</summary>
public sealed class AppConfig
{
    public required int Port { get; init; }
    public required string DatabaseUrl { get; init; }
    public required int DbPoolMax { get; init; }
    public required string RedisUrl { get; init; }
    public required string S3Endpoint { get; init; }
    public required string S3AccessKey { get; init; }
    public required string S3SecretKey { get; init; }
    public required string S3Bucket { get; init; }
    public required string S3Region { get; init; }
    public required byte[] JwtSecret { get; init; }

    public static AppConfig FromEnvironment()
    {
        var missing = new List<string>();

        string Required(string name)
        {
            var v = Environment.GetEnvironmentVariable(name);
            if (string.IsNullOrWhiteSpace(v))
            {
                missing.Add(name);
                return "";
            }
            return v;
        }

        static string Optional(string name, string fallback)
        {
            var v = Environment.GetEnvironmentVariable(name);
            return string.IsNullOrWhiteSpace(v) ? fallback : v;
        }

        var databaseUrl = Required("DATABASE_URL");
        var redisUrl = Required("REDIS_URL");
        var s3Endpoint = Required("S3_ENDPOINT");
        var s3Access = Required("S3_ACCESS_KEY");
        var s3Secret = Required("S3_SECRET_KEY");
        var s3Bucket = Required("S3_BUCKET");
        var jwtSecret = Required("JWT_SECRET");

        if (missing.Count > 0)
        {
            throw new InvalidOperationException(
                "missing required environment variables: " + string.Join(", ", missing));
        }

        if (!int.TryParse(Optional("PORT", "8080"), out var port) || port is < 1 or > 65535)
        {
            throw new InvalidOperationException("PORT must be an integer 1..65535");
        }

        if (!int.TryParse(Optional("DB_POOL_MAX", "20"), out var poolMax) || poolMax < 1)
        {
            throw new InvalidOperationException("DB_POOL_MAX must be a positive integer");
        }

        return new AppConfig
        {
            Port = port,
            DatabaseUrl = databaseUrl,
            DbPoolMax = poolMax,
            RedisUrl = redisUrl,
            S3Endpoint = s3Endpoint,
            S3AccessKey = s3Access,
            S3SecretKey = s3Secret,
            S3Bucket = s3Bucket,
            S3Region = Optional("S3_REGION", "us-east-1"),
            JwtSecret = System.Text.Encoding.UTF8.GetBytes(jwtSecret),
        };
    }
}
