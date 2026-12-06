using System.Buffers;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;

namespace SocialApi.Http;

public readonly record struct PageParams(int Limit, long? Before);

public static class RequestHelpers
{
    public const int MaxJsonBody = 64 * 1024;

    /// <summary>Positive int64 path parameter, else 400.</summary>
    public static long RouteId(this HttpContext ctx, string name = "id")
    {
        var raw = ctx.Request.RouteValues[name] as string;
        if (raw is null || !TryPositiveLong(raw, out var id))
            throw ApiException.BadRequest($"invalid path parameter '{name}'");
        return id;
    }

    public static string RouteString(this HttpContext ctx, string name)
        => ctx.Request.RouteValues[name] as string ?? "";

    public static bool TryPositiveLong(ReadOnlySpan<char> s, out long value)
        => long.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out value) && value > 0;

    /// <summary>Cursor pagination params (SPEC §2.2).</summary>
    public static PageParams Paging(this HttpContext ctx)
    {
        var q = ctx.Request.Query;
        var limit = 20;
        if (q.TryGetValue("limit", out var lv))
        {
            if (lv.Count != 1 || !int.TryParse(lv[0], NumberStyles.None, CultureInfo.InvariantCulture, out limit)
                || limit is < 1 or > 100)
                throw ApiException.BadRequest("limit must be an integer 1..100");
        }

        long? before = null;
        if (q.TryGetValue("before", out var bv))
        {
            if (bv.Count != 1 || !TryPositiveLong(bv[0], out var b))
                throw ApiException.BadRequest("before must be a positive integer");
            before = b;
        }

        return new PageParams(limit, before);
    }

    public static string? QueryString(this HttpContext ctx, string name)
    {
        var v = ctx.Request.Query[name];
        return v.Count == 0 ? null : v[0];
    }

    /// <summary>
    /// Reads a JSON body (max 64 KiB, else 413). Bad or missing JSON -> 400. Unknown fields are ignored.
    /// </summary>
    public static async ValueTask<T> ReadJson<T>(this HttpContext ctx, JsonTypeInfo<T> typeInfo) where T : class
    {
        var req = ctx.Request;
        if (req.ContentLength is > MaxJsonBody) throw ApiException.TooLarge();

        var ct = ctx.RequestAborted;
        var buffer = ArrayPool<byte>.Shared.Rent(req.ContentLength is { } cl and > 0 ? (int)cl + 1 : 4096);
        var length = 0;
        try
        {
            while (true)
            {
                if (length == buffer.Length)
                {
                    if (buffer.Length > MaxJsonBody) throw ApiException.TooLarge();
                    var bigger = ArrayPool<byte>.Shared.Rent(Math.Min(buffer.Length * 2, MaxJsonBody + 1));
                    buffer.AsSpan(0, length).CopyTo(bigger);
                    ArrayPool<byte>.Shared.Return(buffer);
                    buffer = bigger;
                }

                var read = await req.Body.ReadAsync(buffer.AsMemory(length, buffer.Length - length), ct);
                if (read == 0) break;
                length += read;
                if (length > MaxJsonBody) throw ApiException.TooLarge();
            }

            if (length == 0) throw ApiException.BadRequest("request body is required");

            T? value;
            try
            {
                value = JsonSerializer.Deserialize(buffer.AsSpan(0, length), typeInfo);
            }
            // JsonException: syntax / type errors and invalid UTF-8. InvalidOperationException and
            // ArgumentException (DecoderFallbackException): strings that cannot be transcoded.
            catch (Exception ex) when (ex is JsonException or InvalidOperationException or ArgumentException)
            {
                throw ApiException.BadRequest("invalid JSON body");
            }

            return value ?? throw ApiException.BadRequest("JSON object expected");
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

    // ------------------------------------------------------------ responses

    public static Task Json<T>(this HttpContext ctx, T value, JsonTypeInfo<T> typeInfo, int status = 200)
    {
        ctx.Response.StatusCode = status;
        return ctx.Response.WriteAsJsonAsync(value, typeInfo);
    }

    public static Task NoContent(this HttpContext ctx)
    {
        ctx.Response.StatusCode = 204;
        return Task.CompletedTask;
    }

    public static Task Bytes(this HttpContext ctx, ReadOnlyMemory<byte> body, string contentType, int status = 200)
    {
        var res = ctx.Response;
        res.StatusCode = status;
        res.ContentType = contentType;
        res.ContentLength = body.Length;
        return res.Body.WriteAsync(body, ctx.RequestAborted).AsTask();
    }
}
