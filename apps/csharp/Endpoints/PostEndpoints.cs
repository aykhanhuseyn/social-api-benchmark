using Npgsql;
using SocialApi.Auth;
using SocialApi.Data;
using SocialApi.Http;
using SocialApi.Infrastructure;
using SocialApi.Models;

namespace SocialApi.Endpoints;

public static class PostEndpoints
{
    public static void MapPosts(this IEndpointRouteBuilder app, AppServices s)
    {
        var g = app.MapGroup("/api/posts").RequireUser();
        g.Post("", s, Create);                          // 27
        g.Get("/{id}", s, GetPost);                     // 28
        g.Patch("/{id}", s, Edit);                      // 29
        g.Delete("/{id}", s, Remove);                   // 30
        g.Post("/{id}/like", s, Like);                  // 31
        g.Delete("/{id}/like", s, Unlike);              // 32
        g.Get("/{id}/likes", s, Likers);                // 33
        g.Get("/{id}/comments", s, Comments);           // 34
        g.Post("/{id}/comments", s, AddComment);        // 35
        g.Post("/{id}/bookmark", s, Bookmark);          // 37
        g.Delete("/{id}/bookmark", s, Unbookmark);      // 38

        app.Delete("/api/comments/{id}", s, DeleteComment).RequireUser(); // 36
    }

    private static async Task Create(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var req = await ctx.ReadJson(Json.Ctx.CreatePostRequest);
        var body = Validation.Text(req.Body, "body", 1, 500);
        var mediaId = req.MediaId;
        if (mediaId is <= 0) throw ApiException.BadRequest("invalid media_id");
        var tags = Validation.Hashtags(body);
        var ct = ctx.RequestAborted;

        await using var conn = await s.Db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);

        if (mediaId is { } mid)
        {
            await using var check = conn.Cmd("SELECT 1 FROM media WHERE id = $1 AND user_id = $2", tx).P(mid).P(me);
            if (await check.ExecuteScalarAsync(ct) is null) throw ApiException.BadRequest("media_id not found");
        }

        long postId;
        await using (var ins = conn.Cmd(
            "INSERT INTO posts (user_id, body, media_id) VALUES ($1, $2, $3) RETURNING id, created_at", tx)
            .P(me).P(body).P(mediaId))
        {
            postId = (long)(await ins.ExecuteScalarAsync(ct))!;
        }

        await PostSql.InsertHashtags(conn, tx, postId, tags, ct);

        Post? post;
        await using (var sel = conn.Cmd(PostSql.ById, tx).P(me).P(postId))
        {
            post = await PostSql.One(sel, ct);
        }
        await tx.CommitAsync(ct);

        await ctx.Json(post!, Json.Ctx.Post, 201);
    }

    private static async Task GetPost(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        await using var cmd = s.Db.CreateCommand(PostSql.ById).P(ctx.Me()).P(id);
        var post = await PostSql.One(cmd, ctx.RequestAborted) ?? throw ApiException.NotFound("post not found");
        await ctx.Json(post, Json.Ctx.Post);
    }

    private static async Task Edit(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var id = ctx.RouteId();
        var req = await ctx.ReadJson(Json.Ctx.BodyRequest);
        var body = Validation.Text(req.Body, "body", 1, 500);
        var tags = Validation.Hashtags(body);
        var ct = ctx.RequestAborted;

        await using var conn = await s.Db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);

        int updated;
        await using (var upd = conn.Cmd(
            "UPDATE posts SET body = $2, updated_at = now() WHERE id = $1 AND user_id = $3", tx).P(id).P(body).P(me))
        {
            updated = await upd.ExecuteNonQueryAsync(ct);
        }
        if (updated == 0) await ThrowNotFoundOrForbidden(conn, tx, id, ct);

        await using (var del = conn.Cmd("DELETE FROM post_hashtags WHERE post_id = $1", tx).P(id))
        {
            await del.ExecuteNonQueryAsync(ct);
        }
        await PostSql.InsertHashtags(conn, tx, id, tags, ct);

        Post? post;
        await using (var sel = conn.Cmd(PostSql.ById, tx).P(me).P(id))
        {
            post = await PostSql.One(sel, ct);
        }
        await tx.CommitAsync(ct);

        await ctx.Json(post!, Json.Ctx.Post);
    }

    private static async Task Remove(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var id = ctx.RouteId();
        var ct = ctx.RequestAborted;

        await using var conn = await s.Db.OpenConnectionAsync(ct);
        int deleted;
        await using (var cmd = conn.Cmd("DELETE FROM posts WHERE id = $1 AND user_id = $2").P(id).P(me))
        {
            deleted = await cmd.ExecuteNonQueryAsync(ct);
        }
        if (deleted == 0) await ThrowNotFoundOrForbidden(conn, null, id, ct);
        await ctx.NoContent();
    }

    private static async Task ThrowNotFoundOrForbidden(NpgsqlConnection conn, NpgsqlTransaction? tx, long postId, CancellationToken ct)
    {
        await using var cmd = conn.Cmd("SELECT user_id FROM posts WHERE id = $1", tx).P(postId);
        if (await cmd.ExecuteScalarAsync(ct) is null) throw ApiException.NotFound("post not found");
        throw ApiException.Forbidden("not the owner of this post");
    }

    private static async Task Like(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var id = ctx.RouteId();
        var ct = ctx.RequestAborted;
        try
        {
            await using var conn = await s.Db.OpenConnectionAsync(ct);
            await using var tx = await conn.BeginTransactionAsync(ct);
            bool inserted;
            await using (var cmd = conn.Cmd(
                "INSERT INTO likes (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING post_id", tx).P(me).P(id))
            {
                inserted = await cmd.ExecuteScalarAsync(ct) is not null;
            }
            if (inserted)
            {
                await using var n = conn.Cmd("""
                    INSERT INTO notifications (user_id, actor_id, type, post_id)
                    SELECT p.user_id, $1, 'like', p.id FROM posts p WHERE p.id = $2 AND p.user_id <> $1
                    """, tx).P(me).P(id);
                await n.ExecuteNonQueryAsync(ct);
            }
            await tx.CommitAsync(ct);
        }
        catch (PostgresException ex) when (ex.IsForeignKeyViolation())
        {
            throw ApiException.NotFound("post not found");
        }
        await ctx.NoContent();
    }

    private static async Task Unlike(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var id = ctx.RouteId();
        await using var cmd = s.Db.CreateCommand("DELETE FROM likes WHERE user_id = $1 AND post_id = $2").P(me).P(id);
        await cmd.ExecuteNonQueryAsync(ctx.RequestAborted);
        await ctx.NoContent();
    }

    private static async Task Likers(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        var page = ctx.Paging();
        await using var cmd = s.Db.CreateCommand("""
            SELECT u.id, u.username, u.display_name, u.avatar_key
            FROM likes l JOIN users u ON u.id = l.user_id
            WHERE l.post_id = $1 AND ($2::bigint IS NULL OR l.user_id < $2)
            ORDER BY l.user_id DESC LIMIT $3
            """).P(id).P(page.Before).P(page.Limit);
        await ctx.Json(await Users.SummaryPage(cmd, page.Limit, ctx.RequestAborted), Json.Ctx.PageUserSummary);
    }

    private static async Task Comments(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        var page = ctx.Paging();
        var ct = ctx.RequestAborted;
        var items = new List<Comment>(page.Limit);
        await using (var cmd = s.Db.CreateCommand("""
            SELECT c.id, c.post_id, c.body, c.created_at, u.id, u.username, u.display_name, u.avatar_key
            FROM comments c JOIN users u ON u.id = c.user_id
            WHERE c.post_id = $1 AND ($2::bigint IS NULL OR c.id < $2)
            ORDER BY c.id DESC LIMIT $3
            """).P(id).P(page.Before).P(page.Limit))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct))
                items.Add(new Comment(r.GetInt64(0), r.GetInt64(1), Users.ReadSummary(r, 4), r.GetString(2), r.GetDateTime(3)));
        }
        await ctx.Json(new Page<Comment>(items, items.Count == page.Limit ? items[^1].Id : null), Json.Ctx.PageComment);
    }

    private static async Task AddComment(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var id = ctx.RouteId();
        var req = await ctx.ReadJson(Json.Ctx.BodyRequest);
        var body = Validation.Text(req.Body, "body", 1, 300);
        var ct = ctx.RequestAborted;

        Comment comment;
        try
        {
            await using var conn = await s.Db.OpenConnectionAsync(ct);
            await using var tx = await conn.BeginTransactionAsync(ct);

            // Insert + author summary in one statement (same as the Go / Rust apps). FK 23503 -> 404.
            await using (var ins = conn.Cmd("""
                WITH c AS (
                  INSERT INTO comments (post_id, user_id, body) VALUES ($1, $2, $3) RETURNING id, created_at
                )
                SELECT c.id, c.created_at, u.id, u.username, u.display_name, u.avatar_key
                FROM c JOIN users u ON u.id = $2
                """, tx).P(id).P(me).P(body))
            await using (var r = await ins.ExecuteReaderAsync(ct))
            {
                if (!await r.ReadAsync(ct)) throw ApiException.Unauthorized("user no longer exists");
                comment = new Comment(r.GetInt64(0), id, Users.ReadSummary(r, 2), body, r.GetDateTime(1));
            }

            await using (var n = conn.Cmd("""
                INSERT INTO notifications (user_id, actor_id, type, post_id)
                SELECT p.user_id, $1, 'comment', p.id FROM posts p WHERE p.id = $2 AND p.user_id <> $1
                """, tx).P(me).P(id))
            {
                await n.ExecuteNonQueryAsync(ct);
            }

            await tx.CommitAsync(ct);
        }
        catch (PostgresException ex) when (ex.IsForeignKeyViolation())
        {
            throw ApiException.NotFound("post not found");
        }

        await ctx.Json(comment, Json.Ctx.Comment, 201);
    }

    private static async Task DeleteComment(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var id = ctx.RouteId();
        var ct = ctx.RequestAborted;

        await using var conn = await s.Db.OpenConnectionAsync(ct);
        int deleted;
        await using (var cmd = conn.Cmd("""
            DELETE FROM comments c USING posts p
            WHERE c.id = $1 AND p.id = c.post_id AND (c.user_id = $2 OR p.user_id = $2)
            """).P(id).P(me))
        {
            deleted = await cmd.ExecuteNonQueryAsync(ct);
        }
        if (deleted == 0)
        {
            await using var check = conn.Cmd("SELECT 1 FROM comments WHERE id = $1").P(id);
            if (await check.ExecuteScalarAsync(ct) is null) throw ApiException.NotFound("comment not found");
            throw ApiException.Forbidden("not allowed to delete this comment");
        }
        await ctx.NoContent();
    }

    private static async Task Bookmark(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var id = ctx.RouteId();
        try
        {
            await using var cmd = s.Db.CreateCommand(
                "INSERT INTO bookmarks (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING").P(me).P(id);
            await cmd.ExecuteNonQueryAsync(ctx.RequestAborted);
        }
        catch (PostgresException ex) when (ex.IsForeignKeyViolation())
        {
            throw ApiException.NotFound("post not found");
        }
        await ctx.NoContent();
    }

    private static async Task Unbookmark(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var id = ctx.RouteId();
        await using var cmd = s.Db.CreateCommand("DELETE FROM bookmarks WHERE user_id = $1 AND post_id = $2").P(me).P(id);
        await cmd.ExecuteNonQueryAsync(ctx.RequestAborted);
        await ctx.NoContent();
    }
}
