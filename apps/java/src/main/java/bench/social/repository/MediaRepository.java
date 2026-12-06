package bench.social.repository;

import static bench.social.repository.Rows.args;

import bench.social.dto.Dto.HashtagCount;
import bench.social.dto.Dto.Media;
import bench.social.dto.Dto.Stats;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

/** Media rows, global stats and trending hashtags. SQL from SPEC §8. */
@Repository
public class MediaRepository {

    public record MediaRow(long id, long userId, String objectKey, String thumbKey, String contentType, int size,
                           int width, int height, String createdAt) {

        public Media toDto() {
            return new Media(id, "/api/media/" + id + "/raw", "/api/media/" + id + "/thumb", width, height,
                    contentType, size, createdAt);
        }
    }

    private final JdbcTemplate jdbc;

    public MediaRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public MediaRow insert(long userId, String objectKey, String thumbKey, String contentType, int size, int width,
                           int height) {
        return jdbc.query("""
                INSERT INTO media (user_id, object_key, thumb_key, content_type, size_bytes, width, height)
                VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id, created_at""",
                args(userId, objectKey, thumbKey, contentType, size, width, height),
                (rs, n) -> new MediaRow(rs.getLong("id"), userId, objectKey, thumbKey, contentType, size, width, height,
                        Rows.ts(rs, "created_at"))).getFirst();
    }

    public Optional<MediaRow> find(long id) {
        return jdbc.query("""
                SELECT id, user_id, object_key, thumb_key, content_type, size_bytes, width, height, created_at
                FROM media WHERE id = ?""", args(id),
                (rs, n) -> new MediaRow(rs.getLong("id"), rs.getLong("user_id"), rs.getString("object_key"),
                        rs.getString("thumb_key"), rs.getString("content_type"), rs.getInt("size_bytes"),
                        rs.getInt("width"), rs.getInt("height"), Rows.ts(rs, "created_at")))
                .stream().findFirst();
    }

    public Stats stats() {
        return jdbc.query("""
                SELECT (SELECT count(*) FROM users), (SELECT count(*) FROM posts), (SELECT count(*) FROM comments),
                       (SELECT count(*) FROM likes), (SELECT count(*) FROM follows)""",
                (rs, n) -> new Stats(rs.getLong(1), rs.getLong(2), rs.getLong(3), rs.getLong(4), rs.getLong(5),
                        Rows.iso(Instant.now()))).getFirst();
    }

    public List<HashtagCount> trendingHashtags() {
        return jdbc.query("""
                SELECT h.tag, count(*) AS post_count
                FROM post_hashtags ph JOIN posts p ON p.id = ph.post_id JOIN hashtags h ON h.id = ph.hashtag_id
                WHERE p.created_at > now() - interval '7 days'
                GROUP BY h.tag ORDER BY post_count DESC, h.tag ASC LIMIT 10""",
                (rs, n) -> new HashtagCount(rs.getString(1), rs.getLong(2)));
    }
}
