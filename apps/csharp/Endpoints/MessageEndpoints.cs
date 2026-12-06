using Npgsql;
using SocialApi.Auth;
using SocialApi.Data;
using SocialApi.Http;
using SocialApi.Infrastructure;
using SocialApi.Models;

namespace SocialApi.Endpoints;

public static class MessageEndpoints
{
    public static void MapMessages(this IEndpointRouteBuilder app, AppServices s)
    {
        var g = app.MapGroup("/api/conversations").RequireUser();
        g.Get("", s, Conversations);                     // 49
        g.Get("/{userId}/messages", s, Thread);          // 50
        g.Post("/{userId}/messages", s, Send);           // 51
        g.Post("/{userId}/read", s, MarkRead);           // 52
    }

    private static Message ReadMessage(NpgsqlDataReader r) => new(
        r.GetInt64(0), r.GetInt64(1), r.GetInt64(2), r.GetString(3), r.GetDateTime(4),
        r.IsDBNull(5) ? null : r.GetDateTime(5));

    private static async Task Conversations(HttpContext ctx, AppServices s)
    {
        var ct = ctx.RequestAborted;
        var items = new List<ConversationItem>();
        await using (var cmd = s.Db.CreateCommand("""
            WITH mine AS (
              SELECT id, sender_id, recipient_id, body, created_at, read_at,
                     CASE WHEN sender_id = $1 THEN recipient_id ELSE sender_id END AS other_id
              FROM messages WHERE sender_id = $1 OR recipient_id = $1
            ), last AS (
              SELECT DISTINCT ON (other_id) * FROM mine ORDER BY other_id, id DESC
            )
            SELECT l.id, l.sender_id, l.recipient_id, l.body, l.created_at, l.read_at,
                   u.id AS user_id, u.username, u.display_name, u.avatar_key,
                   (SELECT count(*) FROM messages m
                     WHERE m.sender_id = l.other_id AND m.recipient_id = $1 AND m.read_at IS NULL) AS unread_count
            FROM last l JOIN users u ON u.id = l.other_id
            ORDER BY l.id DESC LIMIT 50
            """).P(ctx.Me()))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct))
                items.Add(new ConversationItem(Users.ReadSummary(r, 6), ReadMessage(r), r.GetInt64(10)));
        }
        await ctx.Json(new ItemList<ConversationItem>(items), Json.Ctx.ItemListConversationItem);
    }

    private static async Task Thread(HttpContext ctx, AppServices s)
    {
        var other = ctx.RouteId("userId");
        var page = ctx.Paging();
        var ct = ctx.RequestAborted;
        var items = new List<Message>(page.Limit);
        await using (var cmd = s.Db.CreateCommand("""
            SELECT id, sender_id, recipient_id, body, created_at, read_at FROM messages
            WHERE ((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1))
              AND ($3::bigint IS NULL OR id < $3)
            ORDER BY id DESC LIMIT $4
            """).P(ctx.Me()).P(other).P(page.Before).P(page.Limit))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct)) items.Add(ReadMessage(r));
        }
        await ctx.Json(new Page<Message>(items, items.Count == page.Limit ? items[^1].Id : null), Json.Ctx.PageMessage);
    }

    private static async Task Send(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var other = ctx.RouteId("userId");
        var req = await ctx.ReadJson(Json.Ctx.BodyRequest);
        var body = Validation.Text(req.Body, "body", 1, 1000);
        if (other == me) throw ApiException.BadRequest("cannot message yourself");

        Message msg;
        try
        {
            await using var cmd = s.Db.CreateCommand(
                "INSERT INTO messages (sender_id, recipient_id, body) VALUES ($1, $2, $3) RETURNING id, created_at")
                .P(me).P(other).P(body);
            await using var r = await cmd.ExecuteReaderAsync(ctx.RequestAborted);
            await r.ReadAsync(ctx.RequestAborted);
            msg = new Message(r.GetInt64(0), me, other, body, r.GetDateTime(1), null);
        }
        catch (PostgresException ex) when (ex.IsForeignKeyViolation())
        {
            throw ApiException.NotFound("user not found");
        }

        await ctx.Json(msg, Json.Ctx.Message, 201);
    }

    private static async Task MarkRead(HttpContext ctx, AppServices s)
    {
        var other = ctx.RouteId("userId");
        await using var cmd = s.Db.CreateCommand(
            "UPDATE messages SET read_at = now() WHERE sender_id = $1 AND recipient_id = $2 AND read_at IS NULL")
            .P(other).P(ctx.Me());
        await cmd.ExecuteNonQueryAsync(ctx.RequestAborted);
        await ctx.NoContent();
    }
}
