using Microsoft.AspNetCore.Server.Kestrel.Core;
using Npgsql;
using SocialApi.Auth;
using SocialApi.Config;
using SocialApi.Endpoints;
using SocialApi.Http;
using SocialApi.Infrastructure;
using StackExchange.Redis;

// ---------------------------------------------------------------- configuration (fail fast)
AppConfig cfg;
NpgsqlDataSource dataSource;
ConfigurationOptions redisOptions;
try
{
    cfg = AppConfig.FromEnvironment();
    // URL parsing errors are config errors too: clear message, no stack trace.
    dataSource = Db.CreateDataSource(cfg.DatabaseUrl, cfg.DbPoolMax);
    redisOptions = Cache.ParseUrl(cfg.RedisUrl);
}
catch (Exception ex) when (ex is InvalidOperationException or ArgumentException or FormatException)
{
    Console.Error.WriteLine("config error: " + ex.Message);
    return 1;
}

// Avoid thread-pool ramp-up stalls when bcrypt (CPU-bound, ~50 ms) occupies pool threads.
ThreadPool.GetMinThreads(out var minWorkers, out var minIo);
ThreadPool.SetMinThreads(Math.Max(minWorkers, 16), Math.Max(minIo, 16));

var builder = WebApplication.CreateSlimBuilder(args);

// No per-request logging; only warnings/errors, to stderr.
builder.Logging.ClearProviders();
builder.Logging.AddSimpleConsole(o => o.SingleLine = true);
builder.Logging.AddFilter((_, level) => level >= LogLevel.Warning);
builder.Services.Configure<Microsoft.Extensions.Logging.Console.ConsoleLoggerOptions>(
    o => o.LogToStandardErrorThreshold = LogLevel.Trace);

builder.Services.Configure<HostOptions>(o => o.ShutdownTimeout = TimeSpan.FromSeconds(8));

// Listen on all interfaces on $PORT (overrides ASPNETCORE_HTTP_PORTS from the base image).
builder.WebHost.UseSetting("HTTP_PORTS", cfg.Port.ToString(System.Globalization.CultureInfo.InvariantCulture));
builder.WebHost.ConfigureKestrel(o =>
{
    o.AddServerHeader = false;
    // JSON bodies are limited to 64 KiB in code; uploads to 5 MiB per file. Nginx allows 6 MiB.
    o.Limits.MaxRequestBodySize = 6 * 1024 * 1024;
    o.Limits.MaxRequestHeadersTotalSize = 32 * 1024;
    o.ConfigureEndpointDefaults(l => l.Protocols = HttpProtocols.Http1);
});

// ---------------------------------------------------------------- infrastructure (retry up to 60 s)
using var startupCts = new CancellationTokenSource(TimeSpan.FromSeconds(60));
var startupLog = LoggerFactory.Create(b => b.AddSimpleConsole(o => o.SingleLine = true)
    .AddFilter((_, l) => l >= LogLevel.Information)).CreateLogger("startup");

var storage = new Storage(cfg);
IConnectionMultiplexer mux;
try
{
    await Retry("postgres", async ct =>
    {
        await using var cmd = dataSource.CreateCommand("SELECT 1");
        await cmd.ExecuteScalarAsync(ct);
    });

    mux = await ConnectionMultiplexer.ConnectAsync(redisOptions);
    await Retry("redis", async _ => await mux.GetDatabase().PingAsync());

    await Retry("s3", storage.EnsureBucket);
}
catch (Exception ex)
{
    Console.Error.WriteLine("startup failed: " + ex.Message);
    return 1;
}

Passwords.Warmup();

builder.Services.AddSingleton(mux);
builder.Services.AddSingleton<Cache>();

var app = builder.Build();

var logger = app.Services.GetRequiredService<ILoggerFactory>().CreateLogger("SocialApi");
var services = new AppServices(cfg, dataSource, app.Services.GetRequiredService<Cache>(), storage, new Jwt(cfg.JwtSecret), logger);

// ---------------------------------------------------------------- pipeline
app.Use((ctx, next) => Errors.Middleware(ctx, next, logger));
app.UseRouting();
app.Use((ctx, next) => AuthExtensions.Middleware(ctx, next, services.Jwt));

app.MapSystem(services);
app.MapAuth(services);
app.MapMe(services);
app.MapUsers(services);
app.MapPosts(services);
app.MapFeeds(services);
app.MapNotifications(services);
app.MapMessages(services);
app.MapMedia(services);
app.MapStats(services);

// Unknown routes -> 404 with the SPEC error body.
app.MapFallback("{*path}", (RequestDelegate)(ctx => Errors.Write(ctx, 404, "not_found", "route not found")));

app.Lifetime.ApplicationStopped.Register(() =>
{
    mux.Dispose();
    dataSource.Dispose();
    storage.Dispose();
});

startupLog.LogInformation("social-csharp listening on :{Port}", cfg.Port);
await app.RunAsync();
return 0;

async Task Retry(string name, Func<CancellationToken, Task> action)
{
    var attempt = 0;
    while (true)
    {
        try
        {
            await action(startupCts.Token);
            return;
        }
        catch (Exception ex) when (!startupCts.IsCancellationRequested)
        {
            attempt++;
            if (attempt == 1 || attempt % 10 == 0)
                startupLog.LogWarning("waiting for {Name}: {Message}", name, ex.Message);
            await Task.Delay(TimeSpan.FromMilliseconds(500), startupCts.Token);
        }
    }
}
