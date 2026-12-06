package bench.social.web;

import bench.social.dto.Dto.Items;
import bench.social.dto.Dto.Page;
import bench.social.dto.Dto.Post;
import bench.social.dto.Dto.Relationship;
import bench.social.dto.Dto.Suggestion;
import bench.social.dto.Dto.UserPublic;
import bench.social.dto.Dto.UserSummary;
import bench.social.error.ApiException;
import bench.social.imaging.GeneratedImages;
import bench.social.repository.PostRepository;
import bench.social.repository.Rows;
import bench.social.repository.UserRepository;
import bench.social.security.AuthInterceptor;
import bench.social.security.Public;
import bench.social.service.AccountService;
import bench.social.service.PostService;
import bench.social.service.RedisCache;
import bench.social.storage.ObjectStorage;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class UserController {

    private static final MediaType IMAGE_PNG = MediaType.IMAGE_PNG;

    private final UserRepository users;
    private final PostRepository posts;
    private final PostService postService;
    private final RedisCache cache;
    private final ObjectStorage storage;

    public UserController(UserRepository users, PostRepository posts, PostService postService, RedisCache cache,
                          ObjectStorage storage) {
        this.users = users;
        this.posts = posts;
        this.postService = postService;
        this.cache = cache;
        this.storage = storage;
    }

    @GetMapping("/api/users/{id}")
    ResponseEntity<byte[]> user(@PathVariable String id) {
        long uid = Params.id(id);
        return cache.cached(AccountService.userCacheKey(uid), 60,
                () -> users.findPublic(uid).orElseThrow(() -> ApiException.notFound("user not found")));
    }

    @GetMapping("/api/users/by-username/{username}")
    UserPublic byUsername(@PathVariable String username) {
        return users.findPublicByUsername(username).orElseThrow(() -> ApiException.notFound("user not found"));
    }

    @GetMapping("/api/users/suggestions")
    Items<Suggestion> suggestions(@RequestAttribute(AuthInterceptor.USER_ID) long me) {
        return new Items<>(users.suggestions(me));
    }

    @GetMapping("/api/users/{id}/posts")
    Page<Post> posts(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id,
                     @RequestParam(required = false) String limit, @RequestParam(required = false) String before) {
        long uid = Params.id(id);
        int l = Params.limit(limit);
        return Rows.page(posts.userPosts(me, uid, Params.before(before), l), l, Post::id);
    }

    @GetMapping("/api/users/{id}/followers")
    Page<UserSummary> followers(@PathVariable String id, @RequestParam(required = false) String limit,
                                @RequestParam(required = false) String before) {
        long uid = Params.id(id);
        int l = Params.limit(limit);
        return Rows.page(users.followers(uid, Params.before(before), l), l, UserSummary::id);
    }

    @GetMapping("/api/users/{id}/following")
    Page<UserSummary> following(@PathVariable String id, @RequestParam(required = false) String limit,
                                @RequestParam(required = false) String before) {
        long uid = Params.id(id);
        int l = Params.limit(limit);
        return Rows.page(users.following(uid, Params.before(before), l), l, UserSummary::id);
    }

    @PostMapping("/api/users/{id}/follow")
    ResponseEntity<Void> follow(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id) {
        postService.follow(me, Params.id(id));
        return ResponseEntity.noContent().build();
    }

    @DeleteMapping("/api/users/{id}/follow")
    ResponseEntity<Void> unfollow(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id) {
        postService.unfollow(me, Params.id(id));
        return ResponseEntity.noContent().build();
    }

    @GetMapping("/api/users/{id}/relationship")
    Relationship relationship(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id) {
        return users.relationship(me, Params.id(id));
    }

    @GetMapping("/api/users/{id}/mutuals")
    Items<UserSummary> mutuals(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id) {
        return new Items<>(users.mutuals(me, Params.id(id)));
    }

    @GetMapping("/api/users/{id}/stats")
    ResponseEntity<byte[]> stats(@PathVariable String id) {
        long uid = Params.id(id);
        return cache.cached("cache:user_stats:" + uid, 60,
                () -> users.stats(uid).orElseThrow(() -> ApiException.notFound("user not found")));
    }

    @Public
    @GetMapping("/api/users/{id}/avatar")
    ResponseEntity<byte[]> avatar(@PathVariable String id) {
        long uid = Params.id(id);
        String key = users.avatarKey(uid).orElseThrow(() -> ApiException.notFound("avatar not found"));
        byte[] data = storage.get(key).orElseThrow(() -> ApiException.notFound("avatar not found"));
        return ResponseEntity.ok().contentType(MediaType.IMAGE_JPEG).body(data);
    }

    @Public
    @GetMapping("/api/users/{id}/identicon.png")
    ResponseEntity<byte[]> identicon(@PathVariable String id) {
        long uid = Params.id(id);
        String username = users.username(uid).orElseThrow(() -> ApiException.notFound("user not found"));
        return ResponseEntity.ok().contentType(IMAGE_PNG).header("Cache-Control", "public, max-age=86400")
                .body(GeneratedImages.identicon(username));
    }

    @GetMapping("/api/users/{id}/activity.png")
    ResponseEntity<byte[]> activity(@PathVariable String id) {
        long uid = Params.id(id);
        if (!users.exists(uid)) {
            throw ApiException.notFound("user not found");
        }
        return ResponseEntity.ok().contentType(IMAGE_PNG).header("Cache-Control", "private, max-age=60")
                .body(GeneratedImages.activity(users.activity(uid)));
    }
}
