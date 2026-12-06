package bench.social.repository;

import static bench.social.repository.Rows.args;

import bench.social.dto.Dto.Post;
import bench.social.dto.Dto.PublicPost;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Optional;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

/** Posts: SPEC §8 post projection, reads and writes. */
@Repository
public class PostRepository {

    /** Post projection; parameters 1 and 2 are $me. */
    private static final String PROJ = """
            SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
                   u.id AS author_id, u.username, u.display_name, u.avatar_key,
                   m.id AS media_id, m.width AS media_width, m.height AS media_height,
                   EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = ?) AS liked_by_me,
                   EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = ?) AS bookmarked_by_me
            FROM posts p
            JOIN users u ON u.id = p.user_id
            LEFT JOIN media m ON m.id = p.media_id
            """;

    private static final String BY_ID = PROJ + "WHERE p.id = ?";

    private static final String USER_POSTS = PROJ + """
            WHERE p.user_id = ? AND (?::bigint IS NULL OR p.id < ?) ORDER BY p.id DESC LIMIT ?""";

    /** Home feed (SPEC §8 fan-in): newest N post ids per followed user (and me) via posts_user_id, then merge. */
    private static final String HOME = """
            SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
                   u.id AS author_id, u.username, u.display_name, u.avatar_key,
                   m.id AS media_id, m.width AS media_width, m.height AS media_height,
                   EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = ?) AS liked_by_me,
                   EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = ?) AS bookmarked_by_me
            FROM (
              SELECT fp.id FROM (SELECT ?::bigint AS uid UNION ALL SELECT followee_id FROM follows WHERE follower_id = ?) f
              CROSS JOIN LATERAL (
                SELECT id FROM posts WHERE user_id = f.uid AND (?::bigint IS NULL OR id < ?) ORDER BY id DESC LIMIT ?
              ) fp
              ORDER BY fp.id DESC LIMIT ?
            ) ids
            JOIN posts p ON p.id = ids.id
            JOIN users u ON u.id = p.user_id
            LEFT JOIN media m ON m.id = p.media_id
            ORDER BY p.id DESC""";

    private static final String GLOBAL = PROJ + """
            WHERE (?::bigint IS NULL OR p.id < ?) ORDER BY p.id DESC LIMIT ?""";

    private static final String SEARCH = PROJ + """
            WHERE p.search @@ plainto_tsquery('english', ?) AND (?::bigint IS NULL OR p.id < ?)
            ORDER BY p.id DESC LIMIT ?""";

    private static final String HASHTAG = PROJ + """
            JOIN post_hashtags ph ON ph.post_id = p.id JOIN hashtags h ON h.id = ph.hashtag_id
            WHERE h.tag = ? AND (?::bigint IS NULL OR p.id < ?) ORDER BY p.id DESC LIMIT ?""";

    private static final String MY_LIKES = PROJ + """
            JOIN likes lk ON lk.post_id = p.id
            WHERE lk.user_id = ? AND (?::bigint IS NULL OR p.id < ?) ORDER BY p.id DESC LIMIT ?""";

    private static final String MY_BOOKMARKS = PROJ + """
            JOIN bookmarks bk ON bk.post_id = p.id
            WHERE bk.user_id = ? AND (?::bigint IS NULL OR p.id < ?) ORDER BY p.id DESC LIMIT ?""";

    private static final String TRENDING = """
            SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
                   u.id AS author_id, u.username, u.display_name, u.avatar_key,
                   m.id AS media_id, m.width AS media_width, m.height AS media_height
            FROM posts p
            JOIN users u ON u.id = p.user_id
            LEFT JOIN media m ON m.id = p.media_id
            WHERE p.created_at > now() - interval '7 days'
            ORDER BY p.like_count DESC, p.id DESC LIMIT 20""";

    private final JdbcTemplate jdbc;

    public PostRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public Optional<Post> findById(long me, long id) {
        return jdbc.query(BY_ID, args(me, me, id), Rows.POST).stream().findFirst();
    }

    public List<Post> userPosts(long me, long userId, Long before, int limit) {
        return jdbc.query(USER_POSTS, args(me, me, userId, before, before, limit), Rows.POST);
    }

    public List<Post> homeFeed(long me, Long before, int limit) {
        return jdbc.query(HOME, args(me, me, me, me, before, before, limit, limit), Rows.POST);
    }

    public List<Post> globalFeed(long me, Long before, int limit) {
        return jdbc.query(GLOBAL, args(me, me, before, before, limit), Rows.POST);
    }

    public List<Post> search(long me, String q, Long before, int limit) {
        return jdbc.query(SEARCH, args(me, me, q, before, before, limit), Rows.POST);
    }

    public List<Post> byHashtag(long me, String tag, Long before, int limit) {
        return jdbc.query(HASHTAG, args(me, me, tag, before, before, limit), Rows.POST);
    }

    public List<Post> myLikes(long me, Long before, int limit) {
        return jdbc.query(MY_LIKES, args(me, me, me, before, before, limit), Rows.POST);
    }

    public List<Post> myBookmarks(long me, Long before, int limit) {
        return jdbc.query(MY_BOOKMARKS, args(me, me, me, before, before, limit), Rows.POST);
    }

    public List<PublicPost> trending() {
        return jdbc.query(TRENDING, Rows.PUBLIC_POST);
    }

    // ------------------------------------------------------------------ writes (run inside a transaction)

    public boolean mediaOwnedBy(long mediaId, long me) {
        return !jdbc.query("SELECT 1 FROM media WHERE id = ? AND user_id = ?", args(mediaId, me),
                (rs, n) -> 1).isEmpty();
    }

    public long insert(long me, String body, Long mediaId) {
        return jdbc.query("INSERT INTO posts (user_id, body, media_id) VALUES (?, ?, ?) RETURNING id, created_at",
                args(me, body, mediaId), (rs, n) -> rs.getLong("id")).getFirst();
    }

    public void insertTags(long postId, String[] tags) {
        jdbc.update("""
                WITH t AS (
                  INSERT INTO hashtags (tag) SELECT unnest(?::text[])
                  ON CONFLICT (tag) DO UPDATE SET tag = EXCLUDED.tag RETURNING id
                ) INSERT INTO post_hashtags (post_id, hashtag_id) SELECT ?, id FROM t""", args(tags, postId));
    }

    public int updateBody(long id, long me, String body) {
        return jdbc.update("UPDATE posts SET body = ?, updated_at = now() WHERE id = ? AND user_id = ?",
                args(body, id, me));
    }

    public void deleteTags(long postId) {
        jdbc.update("DELETE FROM post_hashtags WHERE post_id = ?", args(postId));
    }

    public int delete(long id, long me) {
        return jdbc.update("DELETE FROM posts WHERE id = ? AND user_id = ?", args(id, me));
    }

    /** Owner of a post, or empty when the post does not exist. */
    public Optional<Long> ownerOf(long id) {
        return jdbc.query("SELECT user_id FROM posts WHERE id = ?", args(id), (rs, n) -> rs.getLong(1))
                .stream().findFirst();
    }

    /** Latest posts of a user for the PDF export. */
    public record ExportPost(String body, OffsetDateTime createdAt, int likeCount, int commentCount) {}

    public List<ExportPost> latestForExport(long userId, int limit) {
        return jdbc.query("""
                SELECT body, created_at, like_count, comment_count FROM posts
                WHERE user_id = ? ORDER BY id DESC LIMIT ?""", args(userId, limit),
                (rs, n) -> new ExportPost(rs.getString("body"), Rows.odt(rs, "created_at"),
                        rs.getInt("like_count"), rs.getInt("comment_count")));
    }
}
