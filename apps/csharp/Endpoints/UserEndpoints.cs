using System.Security.Cryptography;
using System.Text;
using Npgsql;
using SocialApi.Auth;
using SocialApi.Data;
using SocialApi.Http;
using SocialApi.Imaging;
using SocialApi.Infrastructure;
using SocialApi.Models;

namespace SocialApi.Endpoints;

public static class UserEndpoints
{
    private static readonly TimeSpan UserTtl = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan StatsTtl = TimeSpan.FromSeconds(60);

    public static void MapUsers(this IEndpointRouteBuilder app, AppServices s)
    {
        // Public image endpoints
        app.Get("/api/users/{id}/avatar", s, Avatar);                 // 24 [public]
        app.Get("/api/users/{id}/identicon.png", s, Identicon);       // 25 [public]

        var g = app.MapGroup("/api/users").RequireUser();
        g.Get("/suggestions", s, Suggestions);                        // 22 (literal wins over {id})
        g.Get("/by-username/{username}", s, ByUsername);              // 14
        g.Get("/{id}", s, GetUser);                                   // 13 [cached]
        g.Get("/{id}/posts", s, UserPosts);                           // 15
        g.Get("/{id}/followers", s, Followers);                       // 16
        g.Get("/{id}/following", s, Following);                       // 17
        g.Post("/{id}/follow", s, Follow);                            // 18
        g.Delete("/{id}/follow", s, Unfollow);                        // 19
        g.Get("/{id}/relationship", s, RelationshipOf);               // 20
        g.Get("/{id}/mutuals", s, Mutuals);                           // 21
        g.Get("/{id}/stats", s, Stats);                               // 23 [cached]
        g.Get("/{id}/activity.png", s, Activity);                     // 26
    }

    private static Task GetUser(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        return s.Cache.Serve(ctx, "cache:user:" + id, UserTtl, async ct =>
        {
            await using var cmd = s.Db.CreateCommand(Users.ById).P(id);
            await using var r = await cmd.ExecuteReaderAsync(ct);
            if (!await r.ReadAsync(ct)) throw ApiException.NotFound("user not found");
            return Users.ReadPublic(r);
        }, Json.Ctx.UserPublic);
    }

    private static async Task ByUsername(HttpContext ctx, AppServices s)
    {
        var username = ctx.RouteString("username");
        UserPublic? user = null;
        // A name that cannot exist (register regex; also NUL / U+FFFD from bad escapes) -> 404, no query.
        if (Validation.Username().IsMatch(username))
        {
            await using var cmd = s.Db.CreateCommand(Users.ByUsername).P(username);
            await using var r = await cmd.ExecuteReaderAsync(ctx.RequestAborted);
            if (await r.ReadAsync(ctx.RequestAborted)) user = Users.ReadPublic(r);
        }
        if (user is null) throw ApiException.NotFound("user not found");
        await ctx.Json(user, Json.Ctx.UserPublic);
    }

    private static async Task UserPosts(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        var page = ctx.Paging();
        await using var cmd = s.Db.CreateCommand(PostSql.ByUser).P(ctx.Me()).P(id).P(page.Before).P(page.Limit);
        await ctx.Json(await PostSql.Page(cmd, page.Limit, ctx.RequestAborted), Json.Ctx.PagePost);
    }

    private static async Task Followers(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        var page = ctx.Paging();
        await using var cmd = s.Db.CreateCommand("""
            SELECT u.id, u.username, u.display_name, u.avatar_key
            FROM follows f JOIN users u ON u.id = f.follower_id
            WHERE f.followee_id = $1 AND ($2::bigint IS NULL OR f.follower_id < $2)
            ORDER BY f.follower_id DESC LIMIT $3
            """).P(id).P(page.Before).P(page.Limit);
        await ctx.Json(await Users.SummaryPage(cmd, page.Limit, ctx.RequestAborted), Json.Ctx.PageUserSummary);
    }

    private static async Task Following(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        var page = ctx.Paging();
        await using var cmd = s.Db.CreateCommand("""
            SELECT u.id, u.username, u.display_name, u.avatar_key
            FROM follows f JOIN users u ON u.id = f.followee_id
            WHERE f.follower_id = $1 AND ($2::bigint IS NULL OR f.followee_id < $2)
            ORDER BY f.followee_id DESC LIMIT $3
            """).P(id).P(page.Before).P(page.Limit);
        await ctx.Json(await Users.SummaryPage(cmd, page.Limit, ctx.RequestAborted), Json.Ctx.PageUserSummary);
    }

    private static async Task Follow(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var id = ctx.RouteId();
        if (id == me) throw ApiException.BadRequest("cannot follow yourself");
        var ct = ctx.RequestAborted;

        try
        {
            await using var conn = await s.Db.OpenConnectionAsync(ct);
            await using var tx = await conn.BeginTransactionAsync(ct);
            bool inserted;
            await using (var cmd = conn.Cmd(
                "INSERT INTO follows (follower_id, followee_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING followee_id", tx)
                .P(me).P(id))
            {
                inserted = await cmd.ExecuteScalarAsync(ct) is not null;
            }
            if (inserted)
            {
                await using var n = conn.Cmd(
                    "INSERT INTO notifications (user_id, actor_id, type) VALUES ($1, $2, 'follow')", tx).P(id).P(me);
                await n.ExecuteNonQueryAsync(ct);
            }
            await tx.CommitAsync(ct);
        }
        catch (PostgresException ex) when (ex.IsForeignKeyViolation())
        {
            throw ApiException.NotFound("user not found");
        }

        await ctx.NoContent();
    }

    private static async Task Unfollow(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var id = ctx.RouteId();
        await using var cmd = s.Db.CreateCommand("DELETE FROM follows WHERE follower_id = $1 AND followee_id = $2").P(me).P(id);
        await cmd.ExecuteNonQueryAsync(ctx.RequestAborted);
        await ctx.NoContent();
    }

    private static async Task RelationshipOf(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var id = ctx.RouteId();
        Relationship rel;
        await using (var cmd = s.Db.CreateCommand("""
            SELECT EXISTS(SELECT 1 FROM follows WHERE follower_id = $1 AND followee_id = $2),
                   EXISTS(SELECT 1 FROM follows WHERE follower_id = $2 AND followee_id = $1)
            """).P(me).P(id))
        await using (var r = await cmd.ExecuteReaderAsync(ctx.RequestAborted))
        {
            await r.ReadAsync(ctx.RequestAborted);
            rel = new Relationship(r.GetBoolean(0), r.GetBoolean(1));
        }
        await ctx.Json(rel, Json.Ctx.Relationship);
    }

    private static async Task Mutuals(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var id = ctx.RouteId();
        await using var cmd = s.Db.CreateCommand("""
            SELECT u.id, u.username, u.display_name, u.avatar_key
            FROM follows a
            JOIN follows b ON b.follower_id = a.followee_id AND b.followee_id = $2
            JOIN users u ON u.id = a.followee_id
            WHERE a.follower_id = $1 ORDER BY u.id LIMIT 20
            """).P(me).P(id);
        var items = await Users.SummaryList(cmd, ctx.RequestAborted);
        await ctx.Json(new ItemList<UserSummary>(items), Json.Ctx.ItemListUserSummary);
    }

    private static async Task Suggestions(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var items = new List<Suggestion>(10);
        await using (var cmd = s.Db.CreateCommand("""
            SELECT u.id, u.username, u.display_name, u.avatar_key, count(*) AS mutual_count
            FROM follows f1
            JOIN follows f2 ON f2.follower_id = f1.followee_id
            JOIN users u ON u.id = f2.followee_id
            WHERE f1.follower_id = $1 AND f2.followee_id <> $1
              AND NOT EXISTS (SELECT 1 FROM follows f3 WHERE f3.follower_id = $1 AND f3.followee_id = f2.followee_id)
            GROUP BY u.id ORDER BY mutual_count DESC, u.id ASC LIMIT 10
            """).P(me))
        await using (var r = await cmd.ExecuteReaderAsync(ctx.RequestAborted))
        {
            while (await r.ReadAsync(ctx.RequestAborted))
                items.Add(new Suggestion(Users.ReadSummary(r), r.GetInt64(4)));
        }
        await ctx.Json(new ItemList<Suggestion>(items), Json.Ctx.ItemListSuggestion);
    }

    private static Task Stats(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        return s.Cache.Serve(ctx, "cache:user_stats:" + id, StatsTtl, async ct =>
        {
            await using var conn = await s.Db.OpenConnectionAsync(ct);
            int posts, followers, following;
            long likes, comments;
            await using (var cmd = conn.Cmd("""
                SELECT u.post_count, u.follower_count, u.following_count,
                       COALESCE((SELECT sum(like_count)    FROM posts WHERE user_id = u.id), 0) AS likes_received,
                       COALESCE((SELECT sum(comment_count) FROM posts WHERE user_id = u.id), 0) AS comments_received
                FROM users u WHERE u.id = $1
                """).P(id))
            await using (var r = await cmd.ExecuteReaderAsync(ct))
            {
                if (!await r.ReadAsync(ct)) throw ApiException.NotFound("user not found");
                posts = r.GetInt32(0);
                followers = r.GetInt32(1);
                following = r.GetInt32(2);
                likes = r.GetInt64(3);
                comments = r.GetInt64(4);
            }

            var tags = new List<TagCount>(5);
            await using (var cmd = conn.Cmd("""
                SELECT h.tag, count(*) AS c FROM post_hashtags ph
                JOIN posts p ON p.id = ph.post_id JOIN hashtags h ON h.id = ph.hashtag_id
                WHERE p.user_id = $1 GROUP BY h.tag ORDER BY c DESC, h.tag ASC LIMIT 5
                """).P(id))
            await using (var r = await cmd.ExecuteReaderAsync(ct))
            {
                while (await r.ReadAsync(ct)) tags.Add(new TagCount(r.GetString(0), r.GetInt64(1)));
            }

            return new UserStats(id, posts, followers, following, likes, comments, tags);
        }, Json.Ctx.UserStats);
    }

    private static async Task Avatar(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        string? key;
        await using (var cmd = s.Db.CreateCommand("SELECT avatar_key FROM users WHERE id = $1").P(id))
        {
            key = await cmd.ExecuteScalarAsync(ctx.RequestAborted) as string;
        }
        if (key is null || !await s.Storage.CopyTo(key, ctx, "image/jpeg"))
            throw ApiException.NotFound("avatar not found");
    }

    private static async Task Identicon(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        string? username;
        await using (var cmd = s.Db.CreateCommand("SELECT username FROM users WHERE id = $1").P(id))
        {
            username = await cmd.ExecuteScalarAsync(ctx.RequestAborted) as string;
        }
        if (username is null) throw ApiException.NotFound("user not found");

        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(username.ToLowerInvariant()));
        var png = Generated.Identicon(hash);
        ctx.Response.Headers.CacheControl = "public, max-age=86400";
        await ctx.Bytes(png, "image/png");
    }

    private static async Task Activity(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        var ct = ctx.RequestAborted;
        await using var conn = await s.Db.OpenConnectionAsync(ct);

        await using (var exists = conn.Cmd("SELECT 1 FROM users WHERE id = $1").P(id))
        {
            if (await exists.ExecuteScalarAsync(ct) is null) throw ApiException.NotFound("user not found");
        }

        var counts = new long[30];
        await using (var cmd = conn.Cmd("""
            SELECT ((now() AT TIME ZONE 'UTC')::date - (created_at AT TIME ZONE 'UTC')::date) AS days_ago, count(*) AS n
            FROM posts
            WHERE user_id = $1 AND created_at >= (((now() AT TIME ZONE 'UTC')::date - 29)::timestamp AT TIME ZONE 'UTC')
            GROUP BY 1
            """).P(id))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct))
            {
                var daysAgo = r.GetInt32(0);
                if (daysAgo is >= 0 and <= 29) counts[29 - daysAgo] = r.GetInt64(1);
            }
        }

        var png = Generated.ActivityChart(counts);
        ctx.Response.Headers.CacheControl = "private, max-age=60";
        await ctx.Bytes(png, "image/png");
    }
}
