package bench.social.service;

import bench.social.dto.Dto.Comment;
import bench.social.dto.Dto.Message;
import bench.social.dto.Dto.Post;
import bench.social.error.ApiException;
import bench.social.repository.InboxRepository;
import bench.social.repository.PostRepository;
import bench.social.repository.SocialRepository;
import bench.social.web.JsonBody.Obj;
import bench.social.web.Text;
import java.util.Locale;
import java.util.TreeSet;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Writes on posts, comments, likes, follows, bookmarks and messages. Multi-statement writes run
 * in one transaction (SPEC §8). FK violations (23503) become 404 in the exception handler.
 */
@Service
public class PostService {

    private static final Pattern HASHTAG = Pattern.compile("#([A-Za-z0-9_]{1,50})");

    private final PostRepository posts;
    private final SocialRepository social;
    private final InboxRepository inbox;
    private final TransactionTemplate tx;

    public PostService(PostRepository posts, SocialRepository social, InboxRepository inbox, TransactionTemplate tx) {
        this.posts = posts;
        this.social = social;
        this.inbox = inbox;
        this.tx = tx;
    }

    /** SPEC §5: lower-case, unique, sorted ascending, first 10. */
    static String[] hashtags(String body) {
        Matcher m = HASHTAG.matcher(body);
        TreeSet<String> tags = new TreeSet<>();
        while (m.find()) {
            tags.add(m.group(1).toLowerCase(Locale.ROOT));
        }
        return tags.stream().limit(10).toArray(String[]::new);
    }

    public Post create(long me, Obj json) {
        String body = Text.trimmed(json.string("body"), 1, 500, "body");
        Long mediaId = json.optPositiveLong("media_id");
        String[] tags = hashtags(body);
        return tx.execute(s -> {
            if (mediaId != null && !posts.mediaOwnedBy(mediaId, me)) {
                throw ApiException.badRequest("media_id must be one of your media");
            }
            long id = posts.insert(me, body, mediaId);
            if (tags.length > 0) {
                posts.insertTags(id, tags);
            }
            return posts.findById(me, id).orElseThrow();
        });
    }

    public Post edit(long me, long id, Obj json) {
        String body = Text.trimmed(json.string("body"), 1, 500, "body");
        String[] tags = hashtags(body);
        return tx.execute(s -> {
            if (posts.updateBody(id, me, body) == 0) {
                throw ownerError(id);
            }
            posts.deleteTags(id);
            if (tags.length > 0) {
                posts.insertTags(id, tags);
            }
            return posts.findById(me, id).orElseThrow();
        });
    }

    public void delete(long me, long id) {
        if (posts.delete(id, me) == 0) {
            throw ownerError(id);
        }
    }

    private ApiException ownerError(long postId) {
        return posts.ownerOf(postId).isPresent()
                ? ApiException.forbidden("not the owner of this post")
                : ApiException.notFound("post not found");
    }

    public void like(long me, long postId) {
        tx.executeWithoutResult(s -> {
            if (social.like(me, postId)) {
                social.notifyPostAuthor(me, postId, "like");
            }
        });
    }

    public void unlike(long me, long postId) {
        social.unlike(me, postId);
    }

    public Comment comment(long me, long postId, Obj json) {
        String body = Text.trimmed(json.string("body"), 1, 300, "body");
        return tx.execute(s -> {
            Comment c = social.insertComment(me, postId, body);
            social.notifyPostAuthor(me, postId, "comment");
            return c;
        });
    }

    public void deleteComment(long me, long commentId) {
        if (social.deleteComment(commentId, me) == 0) {
            throw social.commentExists(commentId)
                    ? ApiException.forbidden("not allowed to delete this comment")
                    : ApiException.notFound("comment not found");
        }
    }

    public void bookmark(long me, long postId) {
        social.bookmark(me, postId);
    }

    public void unbookmark(long me, long postId) {
        social.unbookmark(me, postId);
    }

    public void follow(long me, long userId) {
        if (me == userId) {
            throw ApiException.badRequest("cannot follow yourself");
        }
        tx.executeWithoutResult(s -> {
            if (social.follow(me, userId)) {
                social.notifyFollow(me, userId);
            }
        });
    }

    public void unfollow(long me, long userId) {
        social.unfollow(me, userId);
    }

    public Message sendMessage(long me, long userId, Obj json) {
        if (me == userId) {
            throw ApiException.badRequest("cannot message yourself");
        }
        String body = Text.trimmed(json.string("body"), 1, 1000, "body");
        return inbox.send(me, userId, body);
    }
}
