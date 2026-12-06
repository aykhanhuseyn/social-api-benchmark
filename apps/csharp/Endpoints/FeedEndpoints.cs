using SocialApi.Auth;
using SocialApi.Data;
using SocialApi.Http;
using SocialApi.Infrastructure;
using SocialApi.Models;

namespace SocialApi.Endpoints;

/// <summary>Feeds, trending, search and hashtags (endpoints 39–45).</summary>
public static class FeedEndpoints
{
    private static readonly TimeSpan TrendingPostsTtl = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan TrendingTagsTtl = TimeSpan.FromSeconds(60);

    public static void MapFeeds(this IEndpointRouteBuilder app, AppServices s)
    {
        var g = app.MapGroup("/api").RequireUser();
        g.Get("/feed", s, HomeFeed);                         // 39
        g.Get("/feed/global", s, GlobalFeed);                // 40
        g.Get("/trending/posts", s, TrendingPosts);          // 41 [cached]
        g.Get("/search/posts", s, SearchPosts);              // 42
        g.Get("/search/users", s, SearchUsers);              // 43
        g.Get("/hashtags/{tag}/posts", s, HashtagPosts);     // 44
        g.Get("/trending/hashtags", s, TrendingHashtags);    // 45 [cached]
    }

    private static async Task HomeFeed(HttpContext ctx, AppServices s)
    {
        var page = ctx.Paging();
        await using var cmd = s.Db.CreateCommand(PostSql.HomeFeed).P(ctx.Me()).P(page.Before).P(page.Limit);
        await ctx.Json(await PostSql.Page(cmd, page.Limit, ctx.RequestAborted), Json.Ctx.PagePost);
    }

    private static async Task GlobalFeed(HttpContext ctx, AppServices s)
    {
        var page = ctx.Paging();
        await using var cmd = s.Db.CreateCommand(PostSql.GlobalFeed).P(ctx.Me()).P(page.Before).P(page.Limit);
        await ctx.Json(await PostSql.Page(cmd, page.Limit, ctx.RequestAborted), Json.Ctx.PagePost);
    }

    private static Task TrendingPosts(HttpContext ctx, AppServices s)
        => s.Cache.Serve(ctx, "cache:trending:posts", TrendingPostsTtl, async ct =>
        {
            var items = new List<PublicPost>(20);
            await using var cmd = s.Db.CreateCommand(PostSql.Trending);
            await using var r = await cmd.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct)) items.Add(PostSql.ReadPublicPost(r));
            return new ItemList<PublicPost>(items);
        }, Json.Ctx.ItemListPublicPost);

    private static async Task SearchPosts(HttpContext ctx, AppServices s)
    {
        var q = ctx.QueryString("q");
        if (q is null || q.Length == 0 || Validation.CodePoints(q) > 100)
            throw ApiException.BadRequest("q must be 1..100 characters");
        Validation.Clean(q, "q"); // NUL / lone surrogate -> 400 (SPEC §2)
        var page = ctx.Paging();
        await using var cmd = s.Db.CreateCommand(PostSql.Search).P(ctx.Me()).P(q).P(page.Before).P(page.Limit);
        await ctx.Json(await PostSql.Page(cmd, page.Limit, ctx.RequestAborted), Json.Ctx.PagePost);
    }

    private static async Task SearchUsers(HttpContext ctx, AppServices s)
    {
        var q = ctx.QueryString("q");
        if (q is null || !Validation.UserSearch().IsMatch(q))
            throw ApiException.BadRequest("q must match ^[A-Za-z0-9_]{1,30}$");

        // Escape LIKE metacharacters: '\' and '_' ('%' cannot pass the regex, escaped anyway).
        var escaped = q.Replace("\\", "\\\\").Replace("_", "\\_").Replace("%", "\\%");
        await using var cmd = s.Db.CreateCommand("""
            SELECT id, username, display_name, avatar_key FROM users
            WHERE lower(username) LIKE lower($1) || '%' ORDER BY lower(username) LIMIT 20
            """).P(escaped);
        var items = await Users.SummaryList(cmd, ctx.RequestAborted);
        await ctx.Json(new ItemList<UserSummary>(items), Json.Ctx.ItemListUserSummary);
    }

    private static async Task HashtagPosts(HttpContext ctx, AppServices s)
    {
        var tag = ctx.RouteString("tag");
        if (!Validation.Tag().IsMatch(tag)) throw ApiException.BadRequest("invalid hashtag");
        var page = ctx.Paging();
        await using var cmd = s.Db.CreateCommand(PostSql.ByHashtag)
            .P(ctx.Me()).P(tag.ToLowerInvariant()).P(page.Before).P(page.Limit);
        await ctx.Json(await PostSql.Page(cmd, page.Limit, ctx.RequestAborted), Json.Ctx.PagePost);
    }

    private static Task TrendingHashtags(HttpContext ctx, AppServices s)
        => s.Cache.Serve(ctx, "cache:trending:hashtags", TrendingTagsTtl, async ct =>
        {
            var items = new List<TrendingTag>(10);
            await using var cmd = s.Db.CreateCommand("""
                SELECT h.tag, count(*) AS post_count
                FROM post_hashtags ph JOIN posts p ON p.id = ph.post_id JOIN hashtags h ON h.id = ph.hashtag_id
                WHERE p.created_at > now() - interval '7 days'
                GROUP BY h.tag ORDER BY post_count DESC, h.tag ASC LIMIT 10
                """);
            await using var r = await cmd.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct)) items.Add(new TrendingTag(r.GetString(0), r.GetInt64(1)));
            return new ItemList<TrendingTag>(items);
        }, Json.Ctx.ItemListTrendingTag);
}
