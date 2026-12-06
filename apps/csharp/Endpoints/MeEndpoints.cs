using SocialApi.Auth;
using SocialApi.Data;
using SocialApi.Http;
using SocialApi.Imaging;
using SocialApi.Infrastructure;
using SocialApi.Models;
using SocialApi.Pdf;

namespace SocialApi.Endpoints;

public static class MeEndpoints
{
    public static void MapMe(this IEndpointRouteBuilder app, AppServices s)
    {
        var g = app.MapGroup("/api/me").RequireUser();
        g.Get("", s, GetMe);                         // 6
        g.Patch("", s, PatchMe);                     // 7
        g.Put("/password", s, ChangePassword);       // 8
        g.Post("/avatar", s, UploadAvatar);          // 9
        g.Get("/bookmarks", s, Bookmarks);           // 10
        g.Get("/likes", s, Likes);                   // 11
        g.Get("/export.pdf", s, Export);             // 12
    }

    private static async Task GetMe(HttpContext ctx, AppServices s)
    {
        var me = await Users.LoadMe(s.Db, ctx.Me(), ctx.RequestAborted) ?? throw ApiException.NotFound("user not found");
        await ctx.Json(me, Json.Ctx.Me);
    }

    private static async Task PatchMe(HttpContext ctx, AppServices s)
    {
        var id = ctx.Me();
        var req = await ctx.ReadJson(Json.Ctx.PatchMeRequest);
        var displayName = req.DisplayName is null ? null : Validation.Text(req.DisplayName, "display_name", 1, 50);
        var bio = req.Bio is null ? null : Validation.Text(req.Bio, "bio", 0, 280);

        Me? me;
        await using (var cmd = s.Db.CreateCommand(
            "UPDATE users SET display_name = COALESCE($2, display_name), bio = COALESCE($3, bio) " +
            "WHERE id = $1 RETURNING " + Users.PublicColumns).P(id).PNullableText(displayName).PNullableText(bio))
        await using (var r = await cmd.ExecuteReaderAsync(ctx.RequestAborted))
        {
            me = await r.ReadAsync(ctx.RequestAborted) ? Users.ReadMe(r) : null;
        }

        if (me is null) throw ApiException.NotFound("user not found");
        await s.Cache.Delete("cache:user:" + id);
        await ctx.Json(me, Json.Ctx.Me);
    }

    private static async Task ChangePassword(HttpContext ctx, AppServices s)
    {
        var id = ctx.Me();
        var req = await ctx.ReadJson(Json.Ctx.PasswordRequest);
        if (req.CurrentPassword is null) throw ApiException.BadRequest("current_password is required");
        var newPassword = Validation.Password(req.NewPassword, "new_password");

        string? hash;
        await using (var cmd = s.Db.CreateCommand("SELECT password_hash FROM users WHERE id = $1").P(id))
        {
            hash = await cmd.ExecuteScalarAsync(ctx.RequestAborted) as string;
        }
        if (hash is null) throw ApiException.NotFound("user not found");
        if (!Passwords.Verify(req.CurrentPassword, hash)) throw ApiException.Forbidden("wrong current password");

        var newHash = Passwords.Hash(newPassword);
        await using (var cmd = s.Db.CreateCommand("UPDATE users SET password_hash = $2 WHERE id = $1").P(id).P(newHash))
        {
            await cmd.ExecuteNonQueryAsync(ctx.RequestAborted);
        }
        await ctx.NoContent();
    }

    private static async Task UploadAvatar(HttpContext ctx, AppServices s)
    {
        var id = ctx.Me();
        var file = await Upload.ReadFilePart(ctx);
        var info = ImageService.Validate(file);
        var jpeg = await ImageService.AvatarAsync(file, info, ctx.RequestAborted);

        var key = "avatars/" + id + ".jpg";
        await s.Storage.Put(key, jpeg, "image/jpeg", ctx.RequestAborted);

        Me? me;
        await using (var cmd = s.Db.CreateCommand(
            "UPDATE users SET avatar_key = $2 WHERE id = $1 RETURNING " + Users.PublicColumns).P(id).P(key))
        await using (var r = await cmd.ExecuteReaderAsync(ctx.RequestAborted))
        {
            me = await r.ReadAsync(ctx.RequestAborted) ? Users.ReadMe(r) : null;
        }
        if (me is null) throw ApiException.NotFound("user not found");

        await s.Cache.Delete("cache:user:" + id);
        await ctx.Json(me, Json.Ctx.Me);
    }

    private static async Task Bookmarks(HttpContext ctx, AppServices s)
    {
        var page = ctx.Paging();
        await using var cmd = s.Db.CreateCommand(PostSql.MyBookmarks).P(ctx.Me()).P(page.Before).P(page.Limit);
        await ctx.Json(await PostSql.Page(cmd, page.Limit, ctx.RequestAborted), Json.Ctx.PagePost);
    }

    private static async Task Likes(HttpContext ctx, AppServices s)
    {
        var page = ctx.Paging();
        await using var cmd = s.Db.CreateCommand(PostSql.MyLikes).P(ctx.Me()).P(page.Before).P(page.Limit);
        await ctx.Json(await PostSql.Page(cmd, page.Limit, ctx.RequestAborted), Json.Ctx.PagePost);
    }

    private static async Task Export(HttpContext ctx, AppServices s)
    {
        var id = ctx.Me();
        var ct = ctx.RequestAborted;
        var me = await Users.LoadMe(s.Db, id, ct) ?? throw ApiException.NotFound("user not found");

        var posts = new List<PdfExport.PostLine>(100);
        await using (var cmd = s.Db.CreateCommand(
            "SELECT body, created_at, like_count, comment_count FROM posts WHERE user_id = $1 ORDER BY id DESC LIMIT 100").P(id))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct))
                posts.Add(new PdfExport.PostLine(r.GetString(0), r.GetDateTime(1), r.GetInt32(2), r.GetInt32(3)));
        }

        var pdf = PdfExport.Build(me, posts, DateTime.UtcNow);
        ctx.Response.Headers.ContentDisposition = $"attachment; filename=\"export-{me.Username}.pdf\"";
        await ctx.Bytes(pdf, "application/pdf");
    }
}
