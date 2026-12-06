package bench.social.repository;

import static bench.social.repository.Rows.args;

import bench.social.dto.Dto.Comment;
import bench.social.dto.Dto.UserSummary;
import java.util.List;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;

/** Follows, likes, bookmarks, comments and their notifications. SQL from SPEC §8. */
@Repository
public class SocialRepository {

    private static final RowMapper<Comment> COMMENT = (rs, n) -> new Comment(rs.getLong("id"), rs.getLong("post_id"),
            Rows.summary(rs, "author_id"), rs.getString("body"), Rows.ts(rs, "created_at"));

    private final JdbcTemplate jdbc;

    public SocialRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    // ---------------------------------------------------------------- follows

    /** @return true when a new row was inserted. FK violation (23503) when the user does not exist. */
    public boolean follow(long me, long userId) {
        return !jdbc.query("INSERT INTO follows (follower_id, followee_id) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING followee_id",
                args(me, userId), (rs, n) -> 1).isEmpty();
    }

    public void notifyFollow(long me, long userId) {
        jdbc.update("INSERT INTO notifications (user_id, actor_id, type) VALUES (?, ?, 'follow')", args(userId, me));
    }

    public void unfollow(long me, long userId) {
        jdbc.update("DELETE FROM follows WHERE follower_id = ? AND followee_id = ?", args(me, userId));
    }

    // ---------------------------------------------------------------- likes

    public boolean like(long me, long postId) {
        return !jdbc.query("INSERT INTO likes (user_id, post_id) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING post_id",
                args(me, postId), (rs, n) -> 1).isEmpty();
    }

    /** Notification of type 'like' or 'comment' to the post author, unless the author is me. */
    public void notifyPostAuthor(long me, long postId, String type) {
        jdbc.update("""
                INSERT INTO notifications (user_id, actor_id, type, post_id)
                SELECT p.user_id, ?, ?, p.id FROM posts p WHERE p.id = ? AND p.user_id <> ?""",
                args(me, type, postId, me));
    }

    public void unlike(long me, long postId) {
        jdbc.update("DELETE FROM likes WHERE user_id = ? AND post_id = ?", args(me, postId));
    }

    public List<UserSummary> likers(long postId, Long before, int limit) {
        return jdbc.query("""
                SELECT u.id, u.username, u.display_name, u.avatar_key
                FROM likes l JOIN users u ON u.id = l.user_id
                WHERE l.post_id = ? AND (?::bigint IS NULL OR l.user_id < ?)
                ORDER BY l.user_id DESC LIMIT ?""", args(postId, before, before, limit), Rows.USER_SUMMARY);
    }

    // ---------------------------------------------------------------- bookmarks

    public void bookmark(long me, long postId) {
        jdbc.update("INSERT INTO bookmarks (user_id, post_id) VALUES (?, ?) ON CONFLICT DO NOTHING", args(me, postId));
    }

    public void unbookmark(long me, long postId) {
        jdbc.update("DELETE FROM bookmarks WHERE user_id = ? AND post_id = ?", args(me, postId));
    }

    // ---------------------------------------------------------------- comments

    public List<Comment> comments(long postId, Long before, int limit) {
        return jdbc.query("""
                SELECT c.id, c.post_id, c.body, c.created_at,
                       u.id AS author_id, u.username, u.display_name, u.avatar_key
                FROM comments c JOIN users u ON u.id = c.user_id
                WHERE c.post_id = ? AND (?::bigint IS NULL OR c.id < ?)
                ORDER BY c.id DESC LIMIT ?""", args(postId, before, before, limit), COMMENT);
    }

    /** Inserts a comment and returns it with my UserSummary. FK violation (23503) when the post does not exist. */
    public Comment insertComment(long me, long postId, String body) {
        return jdbc.query("""
                WITH c AS (
                  INSERT INTO comments (post_id, user_id, body) VALUES (?, ?, ?)
                  RETURNING id, post_id, user_id, body, created_at
                )
                SELECT c.id, c.post_id, c.body, c.created_at,
                       u.id AS author_id, u.username, u.display_name, u.avatar_key
                FROM c JOIN users u ON u.id = c.user_id""", args(postId, me, body), COMMENT).getFirst();
    }

    public int deleteComment(long id, long me) {
        return jdbc.update("""
                DELETE FROM comments c USING posts p
                WHERE c.id = ? AND p.id = c.post_id AND (c.user_id = ? OR p.user_id = ?)""", args(id, me, me));
    }

    public boolean commentExists(long id) {
        return !jdbc.query("SELECT 1 FROM comments WHERE id = ?", args(id), (rs, n) -> 1).isEmpty();
    }
}
