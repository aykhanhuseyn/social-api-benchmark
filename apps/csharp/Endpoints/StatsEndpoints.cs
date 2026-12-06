using SocialApi.Auth;
using SocialApi.Data;
using SocialApi.Http;
using SocialApi.Infrastructure;
using SocialApi.Models;

namespace SocialApi.Endpoints;

public static class StatsEndpoints
{
    private static readonly TimeSpan StatsTtl = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan LeaderboardTtl = TimeSpan.FromSeconds(60);

    public static void MapStats(this IEndpointRouteBuilder app, AppServices s)
    {
        app.Get("/api/stats", s, GlobalStatsHandler).RequireUser();     // 57 [cached]
        app.Get("/api/leaderboard", s, Leaderboard).RequireUser();      // 58 [cached]
    }

    private static Task GlobalStatsHandler(HttpContext ctx, AppServices s)
        => s.Cache.Serve(ctx, "cache:stats", StatsTtl, async ct =>
        {
            await using var cmd = s.Db.CreateCommand("""
                SELECT (SELECT count(*) FROM users), (SELECT count(*) FROM posts), (SELECT count(*) FROM comments),
                       (SELECT count(*) FROM likes), (SELECT count(*) FROM follows)
                """);
            await using var r = await cmd.ExecuteReaderAsync(ct);
            await r.ReadAsync(ct);
            return new GlobalStats(r.GetInt64(0), r.GetInt64(1), r.GetInt64(2), r.GetInt64(3), r.GetInt64(4), DateTime.UtcNow);
        }, Json.Ctx.GlobalStats);

    private static Task Leaderboard(HttpContext ctx, AppServices s)
        => s.Cache.Serve(ctx, "cache:leaderboard", LeaderboardTtl, async ct =>
        {
            var items = new List<UserPublic>(20);
            await using var cmd = s.Db.CreateCommand(
                "SELECT " + Users.PublicColumns + " FROM users ORDER BY follower_count DESC, id ASC LIMIT 20");
            await using var r = await cmd.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct)) items.Add(Users.ReadPublic(r));
            return new ItemList<UserPublic>(items);
        }, Json.Ctx.ItemListUserPublic);
}
