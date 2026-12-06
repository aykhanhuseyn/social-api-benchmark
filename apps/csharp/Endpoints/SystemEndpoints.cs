using SocialApi.Http;
using SocialApi.Infrastructure;
using SocialApi.Models;

namespace SocialApi.Endpoints;

public static class SystemEndpoints
{
    private static readonly byte[] Ok = """{"status":"ok"}"""u8.ToArray();

    public static void MapSystem(this IEndpointRouteBuilder app, AppServices s)
    {
        // 1. liveness: no I/O
        app.MapMethods("/health", ["GET"], (RequestDelegate)(ctx => ctx.Bytes(Ok, "application/json; charset=utf-8")));
        // 2. readiness
        app.Get("/health/ready", s, Ready);
    }

    private static async Task Ready(HttpContext ctx, AppServices s)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ctx.RequestAborted);
        cts.CancelAfter(TimeSpan.FromSeconds(5));
        var ok = false;
        try
        {
            var db = CheckDb(s, cts.Token);
            var redis = s.Cache.Ping();
            var s3 = s.Storage.BucketExists(cts.Token);
            await Task.WhenAll(db, redis, s3); // concurrent; observes every failure
            ok = await db && await redis && await s3; // already completed, no blocking .Result
        }
        catch (Exception ex) when (!ctx.RequestAborted.IsCancellationRequested)
        {
            s.Logger.LogWarning(ex, "readiness check failed");
        }

        await ctx.Json(new StatusResponse(ok ? "ok" : "unavailable"), Json.Ctx.StatusResponse, ok ? 200 : 503);
    }

    private static async Task<bool> CheckDb(AppServices s, CancellationToken ct)
    {
        await using var cmd = s.Db.CreateCommand("SELECT 1");
        return await cmd.ExecuteScalarAsync(ct) is 1;
    }
}
