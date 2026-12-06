using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using StackExchange.Redis;

namespace SocialApi.Infrastructure;

/// <summary>
/// Redis access: cache-aside for the SPEC §6 endpoints (fail open) and the login rate limit.
/// One shared <see cref="ConnectionMultiplexer"/>.
/// </summary>
public sealed class Cache(IConnectionMultiplexer mux, ILogger<Cache> logger)
{
    private IDatabase Db => mux.GetDatabase();

    public IConnectionMultiplexer Multiplexer => mux;

    public static ConfigurationOptions ParseUrl(string redisUrl)
    {
        if (!Uri.TryCreate(redisUrl, UriKind.Absolute, out var uri) || (uri.Scheme != "redis" && uri.Scheme != "rediss"))
            throw new InvalidOperationException("REDIS_URL must be redis://host:port/db");

        var options = new ConfigurationOptions
        {
            AbortOnConnectFail = false,
            ConnectTimeout = 5000,
            AsyncTimeout = 2000,
            SyncTimeout = 2000,
            ConnectRetry = 3,
            Ssl = uri.Scheme == "rediss",
            ClientName = "social-csharp",
        };
        options.EndPoints.Add(uri.Host, uri.IsDefaultPort || uri.Port <= 0 ? 6379 : uri.Port);

        var path = uri.AbsolutePath.Trim('/');
        if (path.Length > 0)
        {
            if (!int.TryParse(path, out var db) || db < 0)
                throw new InvalidOperationException("REDIS_URL database must be a number");
            options.DefaultDatabase = db;
        }

        if (!string.IsNullOrEmpty(uri.UserInfo))
        {
            var parts = uri.UserInfo.Split(':', 2);
            if (parts.Length == 2)
            {
                if (parts[0].Length > 0) options.User = Uri.UnescapeDataString(parts[0]);
                options.Password = Uri.UnescapeDataString(parts[1]);
            }
            else
            {
                options.Password = Uri.UnescapeDataString(parts[0]);
            }
        }

        return options;
    }

    /// <summary>Cache read; any Redis error is a miss (fail open).</summary>
    public async Task<byte[]?> TryGet(string key)
    {
        try
        {
            var v = await Db.StringGetAsync(key);
            return v.IsNull ? null : (byte[]?)v;
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            return null;
        }
    }

    public void SetInBackground(string key, byte[] value, TimeSpan ttl)
    {
        try
        {
            Db.StringSet(key, value, ttl, flags: CommandFlags.FireAndForget);
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            // fail open
        }
    }

    public async Task Delete(string key)
    {
        try
        {
            await Db.KeyDeleteAsync(key);
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            logger.LogWarning(ex, "redis DEL {Key} failed", key);
        }
    }

    /// <summary>
    /// INCR rl:login:{name}; EXPIRE 60 when it is the first hit. Returns the counter.
    /// Returns 0 if Redis is down (fail open).
    /// </summary>
    public async Task<long> LoginAttempt(string lowerUsername)
    {
        var key = "rl:login:" + lowerUsername;
        try
        {
            var n = await Db.StringIncrementAsync(key);
            if (n == 1) await Db.KeyExpireAsync(key, TimeSpan.FromSeconds(60));
            return n;
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            logger.LogWarning(ex, "redis rate limit failed");
            return 0;
        }
    }

    public async Task<bool> Ping()
    {
        try
        {
            await Db.PingAsync();
            return true;
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            return false;
        }
    }

    // In-flight recomputations by cache key (SPEC §6 single-flight). An entry lives only while its
    // flight runs: it is coordination, not a cache.
    private readonly ConcurrentDictionary<string, Lazy<Task<byte[]>>> _flights = new(StringComparer.Ordinal);

    /// <summary>
    /// Cache-aside response (SPEC §6): HIT returns the stored body unchanged. On a MISS at most one
    /// recomputation per key runs in this process; concurrent misses for the same key await it (and
    /// also answer <c>X-Cache: MISS</c>). The stored value is the exact response body. Errors from
    /// <paramref name="load"/> are not cached and are shared only with the requests already waiting.
    /// </summary>
    /// <param name="load">Loads the value. Its token is not tied to any one request: the result is shared,
    /// so one client going away must not fail the others (DB command timeout bounds it).</param>
    public async Task Serve<T>(HttpContext ctx, string key, TimeSpan ttl, Func<CancellationToken, Task<T>> load, JsonTypeInfo<T> typeInfo)
    {
        var res = ctx.Response;
        var cached = await TryGet(key);
        if (cached is not null)
        {
            res.Headers["X-Cache"] = "HIT";
            await Http.RequestHelpers.Bytes(ctx, cached, "application/json; charset=utf-8");
            return;
        }

        var bytes = await SingleFlight(key, ttl, load, typeInfo).WaitAsync(ctx.RequestAborted);
        res.Headers["X-Cache"] = "MISS";
        await Http.RequestHelpers.Bytes(ctx, bytes, "application/json; charset=utf-8");
    }

    private Task<byte[]> SingleFlight<T>(string key, TimeSpan ttl, Func<CancellationToken, Task<T>> load, JsonTypeInfo<T> typeInfo)
    {
        if (_flights.TryGetValue(key, out var running)) return running.Value;

        Lazy<Task<byte[]>>? mine = null;
        mine = new Lazy<Task<byte[]>>(() => Fly(key, mine!, ttl, load, typeInfo), LazyThreadSafetyMode.ExecutionAndPublication);
        return _flights.GetOrAdd(key, mine).Value; // only the winner's Lazy ever runs its factory
    }

    private async Task<byte[]> Fly<T>(string key, Lazy<Task<byte[]>> self, TimeSpan ttl, Func<CancellationToken, Task<T>> load, JsonTypeInfo<T> typeInfo)
    {
        try
        {
            await Task.Yield(); // run the query outside the Lazy lock, so waiters never block a thread
            var value = await load(CancellationToken.None);
            var bytes = JsonSerializer.SerializeToUtf8Bytes(value, typeInfo);
            SetInBackground(key, bytes, ttl);
            return bytes;
        }
        finally
        {
            // Remove only our own entry (a later flight for the same key may already be registered).
            _flights.TryRemove(new KeyValuePair<string, Lazy<Task<byte[]>>>(key, self));
        }
    }
}
