using SocialApi.Auth;
using SocialApi.Data;
using SocialApi.Http;
using SocialApi.Infrastructure;
using SocialApi.Models;

namespace SocialApi.Endpoints;

public static class NotificationEndpoints
{
    public static void MapNotifications(this IEndpointRouteBuilder app, AppServices s)
    {
        var g = app.MapGroup("/api/notifications").RequireUser();
        g.Get("", s, List);                       // 46
        g.Get("/unread-count", s, UnreadCount);   // 47
        g.Post("/read-all", s, ReadAll);          // 48
    }

    private static async Task List(HttpContext ctx, AppServices s)
    {
        var page = ctx.Paging();
        var ct = ctx.RequestAborted;
        var items = new List<Notification>(page.Limit);
        await using (var cmd = s.Db.CreateCommand("""
            SELECT n.id, n.type, n.post_id, n.created_at, n.read_at IS NOT NULL AS read,
                   u.id, u.username, u.display_name, u.avatar_key
            FROM notifications n JOIN users u ON u.id = n.actor_id
            WHERE n.user_id = $1 AND ($2::bigint IS NULL OR n.id < $2)
            ORDER BY n.id DESC LIMIT $3
            """).P(ctx.Me()).P(page.Before).P(page.Limit))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct))
            {
                items.Add(new Notification(
                    r.GetInt64(0), r.GetString(1), Users.ReadSummary(r, 5),
                    r.IsDBNull(2) ? null : r.GetInt64(2), r.GetDateTime(3), r.GetBoolean(4)));
            }
        }
        await ctx.Json(new Page<Notification>(items, items.Count == page.Limit ? items[^1].Id : null),
            Json.Ctx.PageNotification);
    }

    private static async Task UnreadCount(HttpContext ctx, AppServices s)
    {
        await using var cmd = s.Db.CreateCommand(
            "SELECT count(*) FROM notifications WHERE user_id = $1 AND read_at IS NULL").P(ctx.Me());
        var count = (long)(await cmd.ExecuteScalarAsync(ctx.RequestAborted))!;
        await ctx.Json(new CountResponse(count), Json.Ctx.CountResponse);
    }

    private static async Task ReadAll(HttpContext ctx, AppServices s)
    {
        await using var cmd = s.Db.CreateCommand(
            "UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL").P(ctx.Me());
        await cmd.ExecuteNonQueryAsync(ctx.RequestAborted);
        await ctx.NoContent();
    }
}
