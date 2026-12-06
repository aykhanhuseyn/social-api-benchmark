package bench.social.web;

import bench.social.dto.Dto.Items;
import bench.social.dto.Dto.Page;
import bench.social.dto.Dto.Post;
import bench.social.dto.Dto.UserSummary;
import bench.social.error.ApiException;
import bench.social.repository.MediaRepository;
import bench.social.repository.PostRepository;
import bench.social.repository.Rows;
import bench.social.repository.UserRepository;
import bench.social.security.AuthInterceptor;
import bench.social.service.RedisCache;
import java.util.Locale;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** Feeds, trending, search, hashtags, global stats and leaderboard. */
@RestController
public class FeedController {

    private final PostRepository posts;
    private final UserRepository users;
    private final MediaRepository stats;
    private final RedisCache cache;

    public FeedController(PostRepository posts, UserRepository users, MediaRepository stats, RedisCache cache) {
        this.posts = posts;
        this.users = users;
        this.stats = stats;
        this.cache = cache;
    }

    @GetMapping("/api/feed")
    Page<Post> home(@RequestAttribute(AuthInterceptor.USER_ID) long me, @RequestParam(required = false) String limit,
                    @RequestParam(required = false) String before) {
        int l = Params.limit(limit);
        return Rows.page(posts.homeFeed(me, Params.before(before), l), l, Post::id);
    }

    @GetMapping("/api/feed/global")
    Page<Post> global(@RequestAttribute(AuthInterceptor.USER_ID) long me, @RequestParam(required = false) String limit,
                      @RequestParam(required = false) String before) {
        int l = Params.limit(limit);
        return Rows.page(posts.globalFeed(me, Params.before(before), l), l, Post::id);
    }

    @GetMapping("/api/trending/posts")
    ResponseEntity<byte[]> trendingPosts() {
        return cache.cached("cache:trending:posts", 30, () -> new Items<>(posts.trending()));
    }

    @GetMapping("/api/trending/hashtags")
    ResponseEntity<byte[]> trendingHashtags() {
        return cache.cached("cache:trending:hashtags", 60, () -> new Items<>(stats.trendingHashtags()));
    }

    @GetMapping("/api/search/posts")
    Page<Post> searchPosts(@RequestAttribute(AuthInterceptor.USER_ID) long me, @RequestParam(required = false) String q,
                           @RequestParam(required = false) String limit, @RequestParam(required = false) String before) {
        if (q == null || q.isEmpty() || Text.length(q) > 100) {
            throw ApiException.badRequest("q must be 1..100 characters");
        }
        int l = Params.limit(limit);
        return Rows.page(posts.search(me, q, Params.before(before), l), l, Post::id);
    }

    @GetMapping("/api/search/users")
    Items<UserSummary> searchUsers(@RequestParam(required = false) String q) {
        if (q == null || !Text.SEARCH_USER.matcher(q).matches()) {
            throw ApiException.badRequest("q must match ^[A-Za-z0-9_]{1,30}$");
        }
        // Escape LIKE wildcards ('\' and '_'; '%' cannot pass the regex).
        String escaped = q.replace("\\", "\\\\").replace("_", "\\_").replace("%", "\\%");
        return new Items<>(users.searchByPrefix(escaped));
    }

    @GetMapping("/api/hashtags/{tag}/posts")
    Page<Post> hashtag(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String tag,
                       @RequestParam(required = false) String limit, @RequestParam(required = false) String before) {
        if (!Text.TAG.matcher(tag).matches()) {
            throw ApiException.badRequest("tag must match ^[A-Za-z0-9_]{1,50}$");
        }
        int l = Params.limit(limit);
        return Rows.page(posts.byHashtag(me, tag.toLowerCase(Locale.ROOT), Params.before(before), l), l, Post::id);
    }

    @GetMapping("/api/stats")
    ResponseEntity<byte[]> globalStats() {
        return cache.cached("cache:stats", 30, stats::stats);
    }

    @GetMapping("/api/leaderboard")
    ResponseEntity<byte[]> leaderboard() {
        return cache.cached("cache:leaderboard", 60, () -> new Items<>(users.leaderboard()));
    }
}
