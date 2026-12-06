package bench.social.web;

import bench.social.dto.Dto.Comment;
import bench.social.dto.Dto.Page;
import bench.social.dto.Dto.Post;
import bench.social.dto.Dto.UserSummary;
import bench.social.error.ApiException;
import bench.social.repository.PostRepository;
import bench.social.repository.Rows;
import bench.social.repository.SocialRepository;
import bench.social.security.AuthInterceptor;
import bench.social.service.PostService;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class PostController {

    private final PostService service;
    private final PostRepository posts;
    private final SocialRepository social;
    private final JsonBody json;

    public PostController(PostService service, PostRepository posts, SocialRepository social, JsonBody json) {
        this.service = service;
        this.posts = posts;
        this.social = social;
        this.json = json;
    }

    @PostMapping("/api/posts")
    ResponseEntity<Post> create(@RequestAttribute(AuthInterceptor.USER_ID) long me, HttpServletRequest req) {
        return ResponseEntity.status(201).body(service.create(me, json.read(req)));
    }

    @GetMapping("/api/posts/{id}")
    Post get(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id) {
        return posts.findById(me, Params.id(id)).orElseThrow(() -> ApiException.notFound("post not found"));
    }

    @PatchMapping("/api/posts/{id}")
    Post edit(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id, HttpServletRequest req) {
        long pid = Params.id(id);
        return service.edit(me, pid, json.read(req));
    }

    @DeleteMapping("/api/posts/{id}")
    ResponseEntity<Void> delete(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id) {
        service.delete(me, Params.id(id));
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/api/posts/{id}/like")
    ResponseEntity<Void> like(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id) {
        service.like(me, Params.id(id));
        return ResponseEntity.noContent().build();
    }

    @DeleteMapping("/api/posts/{id}/like")
    ResponseEntity<Void> unlike(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id) {
        service.unlike(me, Params.id(id));
        return ResponseEntity.noContent().build();
    }

    @GetMapping("/api/posts/{id}/likes")
    Page<UserSummary> likers(@PathVariable String id, @RequestParam(required = false) String limit,
                             @RequestParam(required = false) String before) {
        long pid = Params.id(id);
        int l = Params.limit(limit);
        return Rows.page(social.likers(pid, Params.before(before), l), l, UserSummary::id);
    }

    @GetMapping("/api/posts/{id}/comments")
    Page<Comment> comments(@PathVariable String id, @RequestParam(required = false) String limit,
                           @RequestParam(required = false) String before) {
        long pid = Params.id(id);
        int l = Params.limit(limit);
        return Rows.page(social.comments(pid, Params.before(before), l), l, Comment::id);
    }

    @PostMapping("/api/posts/{id}/comments")
    ResponseEntity<Comment> comment(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id,
                                    HttpServletRequest req) {
        long pid = Params.id(id);
        return ResponseEntity.status(201).body(service.comment(me, pid, json.read(req)));
    }

    @DeleteMapping("/api/comments/{id}")
    ResponseEntity<Void> deleteComment(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id) {
        service.deleteComment(me, Params.id(id));
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/api/posts/{id}/bookmark")
    ResponseEntity<Void> bookmark(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id) {
        service.bookmark(me, Params.id(id));
        return ResponseEntity.noContent().build();
    }

    @DeleteMapping("/api/posts/{id}/bookmark")
    ResponseEntity<Void> unbookmark(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String id) {
        service.unbookmark(me, Params.id(id));
        return ResponseEntity.noContent().build();
    }
}
