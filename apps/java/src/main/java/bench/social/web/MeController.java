package bench.social.web;

import bench.social.config.CpuPool;
import bench.social.dto.Dto.Me;
import bench.social.dto.Dto.Page;
import bench.social.dto.Dto.Post;
import bench.social.pdf.PdfExporter;
import bench.social.repository.PostRepository;
import bench.social.repository.PostRepository.ExportPost;
import bench.social.repository.Rows;
import bench.social.security.AuthInterceptor;
import bench.social.service.AccountService;
import bench.social.service.MediaService;
import jakarta.servlet.http.HttpServletRequest;
import java.util.List;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class MeController {

    private final AccountService accounts;
    private final MediaService media;
    private final PostRepository posts;
    private final JsonBody json;
    private final CpuPool cpu;
    private final Uploads uploads;

    public MeController(AccountService accounts, MediaService media, PostRepository posts, JsonBody json, CpuPool cpu,
                        Uploads uploads) {
        this.accounts = accounts;
        this.media = media;
        this.posts = posts;
        this.json = json;
        this.cpu = cpu;
        this.uploads = uploads;
    }

    @GetMapping("/api/me")
    Me me(@RequestAttribute(AuthInterceptor.USER_ID) long me) {
        return accounts.me(me);
    }

    @PatchMapping("/api/me")
    Me update(@RequestAttribute(AuthInterceptor.USER_ID) long me, HttpServletRequest req) {
        return accounts.updateProfile(me, json.read(req));
    }

    @PutMapping("/api/me/password")
    ResponseEntity<Void> password(@RequestAttribute(AuthInterceptor.USER_ID) long me, HttpServletRequest req) {
        accounts.changePassword(me, json.read(req));
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/api/me/avatar")
    Me avatar(@RequestAttribute(AuthInterceptor.USER_ID) long me, HttpServletRequest req) {
        return uploads.withFile(req, data -> media.avatar(me, data));
    }

    @GetMapping("/api/me/bookmarks")
    Page<Post> bookmarks(@RequestAttribute(AuthInterceptor.USER_ID) long me,
                         @RequestParam(required = false) String limit, @RequestParam(required = false) String before) {
        int l = Params.limit(limit);
        return Rows.page(posts.myBookmarks(me, Params.before(before), l), l, Post::id);
    }

    @GetMapping("/api/me/likes")
    Page<Post> likes(@RequestAttribute(AuthInterceptor.USER_ID) long me,
                     @RequestParam(required = false) String limit, @RequestParam(required = false) String before) {
        int l = Params.limit(limit);
        return Rows.page(posts.myLikes(me, Params.before(before), l), l, Post::id);
    }

    @GetMapping("/api/me/export.pdf")
    ResponseEntity<byte[]> export(@RequestAttribute(AuthInterceptor.USER_ID) long me) {
        Me user = accounts.me(me);
        List<ExportPost> latest = posts.latestForExport(me, 100);
        byte[] pdf = cpu.call(() -> PdfExporter.export(user, latest));
        return ResponseEntity.ok()
                .contentType(MediaType.APPLICATION_PDF)
                .header("Content-Disposition", "attachment; filename=\"export-" + safeFileName(user.username()) + ".pdf\"")
                .body(pdf);
    }

    /** Usernames match ^[A-Za-z0-9_]+$ by registration; anything else is replaced (header injection guard). */
    private static String safeFileName(String s) {
        StringBuilder sb = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            boolean ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_';
            sb.append(ok ? c : '_');
        }
        return sb.toString();
    }
}
