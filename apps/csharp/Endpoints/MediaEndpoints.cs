using SocialApi.Auth;
using SocialApi.Data;
using SocialApi.Http;
using SocialApi.Imaging;
using SocialApi.Infrastructure;
using SocialApi.Models;

namespace SocialApi.Endpoints;

public static class MediaEndpoints
{
    public static void MapMedia(this IEndpointRouteBuilder app, AppServices s)
    {
        app.Post("/api/media", s, UploadMedia).RequireUser();     // 53
        app.Get("/api/media/{id}", s, GetMedia).RequireUser();    // 54
        app.Get("/api/media/{id}/raw", s, Raw);                   // 55 [public]
        app.Get("/api/media/{id}/thumb", s, Thumb);               // 56 [public]
    }

    private static async Task UploadMedia(HttpContext ctx, AppServices s)
    {
        var me = ctx.Me();
        var ct = ctx.RequestAborted;
        var file = await Upload.ReadFilePart(ctx);
        var info = ImageService.Validate(file);
        var thumb = await ImageService.ThumbnailAsync(file, info, ct);

        var uuid = Guid.NewGuid().ToString("D"); // UUID v4, server-generated
        var ext = info.IsPng ? "png" : "jpg";
        var objectKey = $"media/{me}/{uuid}.{ext}";
        var thumbKey = $"media/{me}/{uuid}_thumb.jpg";

        await Task.WhenAll(
            s.Storage.Put(objectKey, file, info.ContentType, ct),
            s.Storage.Put(thumbKey, thumb, "image/jpeg", ct));

        Media media;
        await using (var cmd = s.Db.CreateCommand("""
            INSERT INTO media (user_id, object_key, thumb_key, content_type, size_bytes, width, height)
            VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, created_at
            """).P(me).P(objectKey).P(thumbKey).P(info.ContentType).P(file.Length).P(info.Width).P(info.Height))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            await r.ReadAsync(ct);
            media = Medias.Full(r.GetInt64(0), info.Width, info.Height, info.ContentType, file.Length, r.GetDateTime(1));
        }

        await ctx.Json(media, Json.Ctx.Media, 201);
    }

    private static async Task GetMedia(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        Media? media = null;
        await using (var cmd = s.Db.CreateCommand(
            "SELECT id, content_type, size_bytes, width, height, created_at FROM media WHERE id = $1").P(id))
        await using (var r = await cmd.ExecuteReaderAsync(ctx.RequestAborted))
        {
            if (await r.ReadAsync(ctx.RequestAborted))
                media = Medias.Full(r.GetInt64(0), r.GetInt32(3), r.GetInt32(4), r.GetString(1), r.GetInt32(2), r.GetDateTime(5));
        }
        if (media is null) throw ApiException.NotFound("media not found");
        await ctx.Json(media, Json.Ctx.Media);
    }

    private static async Task Raw(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        string? key = null, contentType = null;
        await using (var cmd = s.Db.CreateCommand("SELECT object_key, content_type FROM media WHERE id = $1").P(id))
        await using (var r = await cmd.ExecuteReaderAsync(ctx.RequestAborted))
        {
            if (await r.ReadAsync(ctx.RequestAborted))
            {
                key = r.GetString(0);
                contentType = r.GetString(1);
            }
        }
        if (key is null || contentType is null || !await s.Storage.CopyTo(key, ctx, contentType))
            throw ApiException.NotFound("media not found");
    }

    private static async Task Thumb(HttpContext ctx, AppServices s)
    {
        var id = ctx.RouteId();
        string? key;
        await using (var cmd = s.Db.CreateCommand("SELECT thumb_key FROM media WHERE id = $1").P(id))
        {
            key = await cmd.ExecuteScalarAsync(ctx.RequestAborted) as string;
        }
        if (key is null || !await s.Storage.CopyTo(key, ctx, "image/jpeg"))
            throw ApiException.NotFound("media not found");
    }
}
