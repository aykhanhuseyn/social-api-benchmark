using SocialApi.Http;

namespace SocialApi.Auth;

/// <summary>Endpoint metadata: the endpoint needs a valid bearer token.</summary>
public sealed class RequiresAuth
{
    public static readonly RequiresAuth Instance = new();
}

public static class AuthExtensions
{
    private static readonly object UserIdKey = new();

    /// <summary>Marks every endpoint in the group as authenticated.</summary>
    public static TBuilder RequireUser<TBuilder>(this TBuilder builder) where TBuilder : IEndpointConventionBuilder
    {
        builder.WithMetadata(RequiresAuth.Instance);
        return builder;
    }

    /// <summary>
    /// Runs after routing. For endpoints with <see cref="RequiresAuth"/> metadata it verifies the
    /// JWT (stateless, no DB) and stores the user id in <see cref="HttpContext.Items"/>.
    /// </summary>
    public static Task Middleware(HttpContext ctx, RequestDelegate next, Jwt jwt)
    {
        var endpoint = ctx.GetEndpoint();
        if (endpoint?.Metadata.GetMetadata<RequiresAuth>() is null) return next(ctx);

        var header = ctx.Request.Headers.Authorization;
        if (header.Count != 1) return Errors.Write(ctx, 401, "unauthorized", "missing bearer token");

        var value = header[0].AsSpan();
        const string prefix = "Bearer ";
        if (value.Length <= prefix.Length || !value.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            return Errors.Write(ctx, 401, "unauthorized", "missing bearer token");

        var userId = jwt.Verify(value[prefix.Length..].Trim());
        if (userId <= 0) return Errors.Write(ctx, 401, "unauthorized", "invalid or expired token");

        ctx.Items[UserIdKey] = userId;
        return next(ctx);
    }

    /// <summary>The authenticated user id (only valid on endpoints marked with RequireUser).</summary>
    public static long Me(this HttpContext ctx)
        => ctx.Items.TryGetValue(UserIdKey, out var v) && v is long id ? id : throw ApiException.Unauthorized();
}
