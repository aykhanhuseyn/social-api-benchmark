using SocialApi.Infrastructure;

namespace SocialApi.Endpoints;

public delegate Task Handler(HttpContext ctx, AppServices s);

/// <summary>
/// Thin wrappers that register plain <see cref="RequestDelegate"/> handlers (no parameter-binding codegen).
/// </summary>
public static class RouteExtensions
{
    private static readonly string[] GetVerb = ["GET"];
    private static readonly string[] PostVerb = ["POST"];
    private static readonly string[] PutVerb = ["PUT"];
    private static readonly string[] PatchVerb = ["PATCH"];
    private static readonly string[] DeleteVerb = ["DELETE"];

    public static IEndpointConventionBuilder Get(this IEndpointRouteBuilder b, string pattern, AppServices s, Handler h)
        => b.MapMethods(pattern, GetVerb, (RequestDelegate)(ctx => h(ctx, s)));

    public static IEndpointConventionBuilder Post(this IEndpointRouteBuilder b, string pattern, AppServices s, Handler h)
        => b.MapMethods(pattern, PostVerb, (RequestDelegate)(ctx => h(ctx, s)));

    public static IEndpointConventionBuilder Put(this IEndpointRouteBuilder b, string pattern, AppServices s, Handler h)
        => b.MapMethods(pattern, PutVerb, (RequestDelegate)(ctx => h(ctx, s)));

    public static IEndpointConventionBuilder Patch(this IEndpointRouteBuilder b, string pattern, AppServices s, Handler h)
        => b.MapMethods(pattern, PatchVerb, (RequestDelegate)(ctx => h(ctx, s)));

    public static IEndpointConventionBuilder Delete(this IEndpointRouteBuilder b, string pattern, AppServices s, Handler h)
        => b.MapMethods(pattern, DeleteVerb, (RequestDelegate)(ctx => h(ctx, s)));
}
