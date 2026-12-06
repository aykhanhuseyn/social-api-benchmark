package bench.social.web;

import bench.social.dto.Dto.Conversation;
import bench.social.dto.Dto.Count;
import bench.social.dto.Dto.Items;
import bench.social.dto.Dto.Message;
import bench.social.dto.Dto.Notification;
import bench.social.dto.Dto.Page;
import bench.social.repository.InboxRepository;
import bench.social.repository.Rows;
import bench.social.security.AuthInterceptor;
import bench.social.service.PostService;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** Notifications and direct messages. */
@RestController
public class InboxController {

    private final InboxRepository inbox;
    private final PostService service;
    private final JsonBody json;

    public InboxController(InboxRepository inbox, PostService service, JsonBody json) {
        this.inbox = inbox;
        this.service = service;
        this.json = json;
    }

    @GetMapping("/api/notifications")
    Page<Notification> notifications(@RequestAttribute(AuthInterceptor.USER_ID) long me,
                                     @RequestParam(required = false) String limit,
                                     @RequestParam(required = false) String before) {
        int l = Params.limit(limit);
        return Rows.page(inbox.notifications(me, Params.before(before), l), l, Notification::id);
    }

    @GetMapping("/api/notifications/unread-count")
    Count unread(@RequestAttribute(AuthInterceptor.USER_ID) long me) {
        return new Count(inbox.unreadCount(me));
    }

    @PostMapping("/api/notifications/read-all")
    ResponseEntity<Void> readAll(@RequestAttribute(AuthInterceptor.USER_ID) long me) {
        inbox.readAll(me);
        return ResponseEntity.noContent().build();
    }

    @GetMapping("/api/conversations")
    Items<Conversation> conversations(@RequestAttribute(AuthInterceptor.USER_ID) long me) {
        return new Items<>(inbox.conversations(me));
    }

    @GetMapping("/api/conversations/{userId}/messages")
    Page<Message> thread(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String userId,
                         @RequestParam(required = false) String limit, @RequestParam(required = false) String before) {
        long other = Params.id(userId);
        int l = Params.limit(limit);
        return Rows.page(inbox.thread(me, other, Params.before(before), l), l, Message::id);
    }

    @PostMapping("/api/conversations/{userId}/messages")
    ResponseEntity<Message> send(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String userId,
                                 HttpServletRequest req) {
        long other = Params.id(userId);
        return ResponseEntity.status(201).body(service.sendMessage(me, other, json.read(req)));
    }

    @PostMapping("/api/conversations/{userId}/read")
    ResponseEntity<Void> read(@RequestAttribute(AuthInterceptor.USER_ID) long me, @PathVariable String userId) {
        inbox.markRead(me, Params.id(userId));
        return ResponseEntity.noContent().build();
    }
}
