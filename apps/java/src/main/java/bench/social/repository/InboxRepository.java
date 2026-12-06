package bench.social.repository;

import static bench.social.repository.Rows.args;

import bench.social.dto.Dto.Conversation;
import bench.social.dto.Dto.Message;
import bench.social.dto.Dto.Notification;
import java.util.List;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;

/** Notifications and direct messages. SQL from SPEC §8. */
@Repository
public class InboxRepository {

    private static final RowMapper<Message> MESSAGE = (rs, n) -> new Message(rs.getLong("id"), rs.getLong("sender_id"),
            rs.getLong("recipient_id"), rs.getString("body"), Rows.ts(rs, "created_at"), Rows.ts(rs, "read_at"));

    private static final RowMapper<Notification> NOTIFICATION = (rs, n) -> {
        long postId = rs.getLong("post_id");
        Long post = rs.wasNull() ? null : postId;
        return new Notification(rs.getLong("id"), rs.getString("type"), Rows.summary(rs, "actor_id"), post,
                Rows.ts(rs, "created_at"), rs.getBoolean("read"));
    };

    private final JdbcTemplate jdbc;

    public InboxRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    // ---------------------------------------------------------------- notifications

    public List<Notification> notifications(long me, Long before, int limit) {
        return jdbc.query("""
                SELECT n.id, n.type, n.post_id, n.created_at, n.read_at IS NOT NULL AS read,
                       u.id AS actor_id, u.username, u.display_name, u.avatar_key
                FROM notifications n JOIN users u ON u.id = n.actor_id
                WHERE n.user_id = ? AND (?::bigint IS NULL OR n.id < ?)
                ORDER BY n.id DESC LIMIT ?""", args(me, before, before, limit), NOTIFICATION);
    }

    public long unreadCount(long me) {
        return jdbc.query("SELECT count(*) FROM notifications WHERE user_id = ? AND read_at IS NULL", args(me),
                (rs, n) -> rs.getLong(1)).getFirst();
    }

    public void readAll(long me) {
        jdbc.update("UPDATE notifications SET read_at = now() WHERE user_id = ? AND read_at IS NULL", args(me));
    }

    // ---------------------------------------------------------------- messages

    public List<Conversation> conversations(long me) {
        return jdbc.query("""
                WITH mine AS (
                  SELECT id, sender_id, recipient_id, body, created_at, read_at,
                         CASE WHEN sender_id = ? THEN recipient_id ELSE sender_id END AS other_id
                  FROM messages WHERE sender_id = ? OR recipient_id = ?
                ), last AS (
                  SELECT DISTINCT ON (other_id) * FROM mine ORDER BY other_id, id DESC
                )
                SELECT l.id, l.sender_id, l.recipient_id, l.body, l.created_at, l.read_at,
                       u.id AS user_id, u.username, u.display_name, u.avatar_key,
                       (SELECT count(*) FROM messages m
                         WHERE m.sender_id = l.other_id AND m.recipient_id = ? AND m.read_at IS NULL) AS unread_count
                FROM last l JOIN users u ON u.id = l.other_id
                ORDER BY l.id DESC LIMIT 50""", args(me, me, me, me),
                (rs, n) -> new Conversation(Rows.summary(rs, "user_id"), MESSAGE.mapRow(rs, n), rs.getLong("unread_count")));
    }

    public List<Message> thread(long me, long other, Long before, int limit) {
        return jdbc.query("""
                SELECT id, sender_id, recipient_id, body, created_at, read_at FROM messages
                WHERE ((sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?))
                  AND (?::bigint IS NULL OR id < ?)
                ORDER BY id DESC LIMIT ?""", args(me, other, other, me, before, before, limit), MESSAGE);
    }

    /** FK violation (23503) when the recipient does not exist. */
    public Message send(long me, long other, String body) {
        return jdbc.query("""
                INSERT INTO messages (sender_id, recipient_id, body) VALUES (?, ?, ?)
                RETURNING id, sender_id, recipient_id, body, created_at, read_at""", args(me, other, body), MESSAGE)
                .getFirst();
    }

    public void markRead(long me, long other) {
        jdbc.update("UPDATE messages SET read_at = now() WHERE sender_id = ? AND recipient_id = ? AND read_at IS NULL",
                args(other, me));
    }
}
