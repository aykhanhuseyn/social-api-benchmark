using SocialApi.Models;

namespace SocialApi.Http;

/// <summary>An error that maps 1:1 to the SPEC §2.1 error body.</summary>
public sealed class ApiException(int status, string code, string message) : Exception(message)
{
    public int Status { get; } = status;
    public string Code { get; } = code;

    public static ApiException BadRequest(string message) => new(400, "bad_request", message);
    public static ApiException Unauthorized(string message = "unauthorized") => new(401, "unauthorized", message);
    public static ApiException Forbidden(string message = "forbidden") => new(403, "forbidden", message);
    public static ApiException NotFound(string message = "not found") => new(404, "not_found", message);
    public static ApiException Conflict(string message) => new(409, "conflict", message);
    public static ApiException TooLarge(string message = "payload too large") => new(413, "payload_too_large", message);
    public static ApiException UnsupportedMedia(string message = "only JPEG or PNG is allowed") => new(415, "unsupported_media_type", message);
    public static ApiException RateLimited(string message = "too many login attempts") => new(429, "rate_limited", message);
}

public static class Errors
{
    public static Task Write(HttpContext ctx, int status, string code, string message)
    {
        ctx.Response.StatusCode = status;
        return ctx.Response.WriteAsJsonAsync(
            new ErrorResponse(new ErrorBody(code, message)), Json.Ctx.ErrorResponse);
    }

    /// <summary>
    /// Outermost middleware: maps exceptions to SPEC error bodies. Never leaks details.
    /// </summary>
    public static async Task Middleware(HttpContext ctx, RequestDelegate next, ILogger logger)
    {
        try
        {
            await next(ctx);
        }
        catch (ApiException ex)
        {
            await WriteIfPossible(ctx, ex.Status, ex.Code, ex.Message);
        }
        catch (BadHttpRequestException ex)
        {
            // Kestrel: body larger than MaxRequestBodySize, malformed request, client too slow.
            if (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
                await WriteIfPossible(ctx, 413, "payload_too_large", "payload too large");
            else
                await WriteIfPossible(ctx, 400, "bad_request", "bad request");
        }
        catch (OperationCanceledException) when (ctx.RequestAborted.IsCancellationRequested)
        {
            // Client went away; nothing to write.
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "unhandled error on {Method} {Path}", ctx.Request.Method, ctx.Request.Path);
            await WriteIfPossible(ctx, 500, "internal", "internal error");
        }
    }

    private static Task WriteIfPossible(HttpContext ctx, int status, string code, string message)
    {
        if (ctx.Response.HasStarted) return Task.CompletedTask;
        ctx.Response.Clear();
        return Write(ctx, status, code, message);
    }
}
