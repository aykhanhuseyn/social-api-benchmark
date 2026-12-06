using Npgsql;
using SocialApi.Auth;
using SocialApi.Config;

namespace SocialApi.Infrastructure;

/// <summary>Singletons shared by all endpoint handlers (captured once at route registration).</summary>
public sealed class AppServices(AppConfig config, NpgsqlDataSource db, Cache cache, Storage storage, Jwt jwt, ILogger logger)
{
    public AppConfig Config { get; } = config;
    public NpgsqlDataSource Db { get; } = db;
    public Cache Cache { get; } = cache;
    public Storage Storage { get; } = storage;
    public Jwt Jwt { get; } = jwt;
    public ILogger Logger { get; } = logger;
}
