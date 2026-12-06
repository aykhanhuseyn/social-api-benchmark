package bench.social.repository;

import static bench.social.repository.Rows.USER_COLS;
import static bench.social.repository.Rows.args;

import bench.social.dto.Dto.Me;
import bench.social.dto.Dto.Relationship;
import bench.social.dto.Dto.Suggestion;
import bench.social.dto.Dto.TagCount;
import bench.social.dto.Dto.UserPublic;
import bench.social.dto.Dto.UserStats;
import bench.social.dto.Dto.UserSummary;
import java.util.List;
import java.util.Optional;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

/** Users, follows (reads) and user statistics. SQL from SPEC §8. */
@Repository
public class UserRepository {

    private static final String BY_ID = "SELECT " + USER_COLS + " FROM users WHERE id = ?";
    private static final String BY_USERNAME = "SELECT " + USER_COLS + " FROM users WHERE lower(username) = lower(?)";

    private final JdbcTemplate jdbc;

    public UserRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public Optional<UserPublic> findPublic(long id) {
        return jdbc.query(BY_ID, args(id), Rows.USER_PUBLIC).stream().findFirst();
    }

    public Optional<Me> findMe(long id) {
        return jdbc.query(BY_ID, args(id), Rows.ME).stream().findFirst();
    }

    public Optional<UserPublic> findPublicByUsername(String username) {
        return jdbc.query(BY_USERNAME, args(username), Rows.USER_PUBLIC).stream().findFirst();
    }

    public record LoginRow(Me me, String passwordHash) {}

    public Optional<LoginRow> findForLogin(String username) {
        return jdbc.query("SELECT " + USER_COLS + ", password_hash FROM users WHERE lower(username) = lower(?)",
                args(username), (rs, n) -> new LoginRow(Rows.ME.mapRow(rs, n), rs.getString("password_hash")))
                .stream().findFirst();
    }

    /** Throws DuplicateKeyException (23505) on duplicate username / email. */
    public Me insert(String username, String email, String passwordHash, String displayName) {
        return jdbc.query("INSERT INTO users (username, email, password_hash, display_name) VALUES (?, ?, ?, ?) RETURNING "
                + USER_COLS, args(username, email, passwordHash, displayName), Rows.ME).getFirst();
    }

    /** Null arguments keep the current value. */
    public Optional<Me> updateProfile(long id, String displayName, String bio) {
        return jdbc.query("UPDATE users SET display_name = COALESCE(?, display_name), bio = COALESCE(?, bio) "
                + "WHERE id = ? RETURNING " + USER_COLS, ps -> {
                    ps.setString(1, displayName);
                    ps.setString(2, bio);
                    ps.setLong(3, id);
                }, Rows.ME).stream().findFirst();
    }

    public Optional<String> passwordHash(long id) {
        return jdbc.query("SELECT password_hash FROM users WHERE id = ?", args(id), (rs, n) -> rs.getString(1))
                .stream().findFirst();
    }

    public void updatePassword(long id, String hash) {
        jdbc.update("UPDATE users SET password_hash = ? WHERE id = ?", args(hash, id));
    }

    public Optional<Me> setAvatar(long id, String key) {
        return jdbc.query("UPDATE users SET avatar_key = ? WHERE id = ? RETURNING " + USER_COLS, args(key, id), Rows.ME)
                .stream().findFirst();
    }

    /** Avatar object key; empty when the user does not exist or has no avatar. */
    public Optional<String> avatarKey(long id) {
        return jdbc.query("SELECT avatar_key FROM users WHERE id = ?", args(id), (rs, n) -> rs.getString(1))
                .stream().filter(k -> k != null).findFirst();
    }

    public Optional<String> username(long id) {
        return jdbc.query("SELECT username FROM users WHERE id = ?", args(id), (rs, n) -> rs.getString(1))
                .stream().findFirst();
    }

    public boolean exists(long id) {
        return !jdbc.query("SELECT 1 FROM users WHERE id = ?", args(id), (rs, n) -> 1).isEmpty();
    }

    public List<UserSummary> followers(long userId, Long before, int limit) {
        return jdbc.query("""
                SELECT u.id, u.username, u.display_name, u.avatar_key
                FROM follows f JOIN users u ON u.id = f.follower_id
                WHERE f.followee_id = ? AND (?::bigint IS NULL OR f.follower_id < ?)
                ORDER BY f.follower_id DESC LIMIT ?""", args(userId, before, before, limit), Rows.USER_SUMMARY);
    }

    public List<UserSummary> following(long userId, Long before, int limit) {
        return jdbc.query("""
                SELECT u.id, u.username, u.display_name, u.avatar_key
                FROM follows f JOIN users u ON u.id = f.followee_id
                WHERE f.follower_id = ? AND (?::bigint IS NULL OR f.followee_id < ?)
                ORDER BY f.followee_id DESC LIMIT ?""", args(userId, before, before, limit), Rows.USER_SUMMARY);
    }

    public Relationship relationship(long me, long other) {
        return jdbc.query("""
                SELECT EXISTS(SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?),
                       EXISTS(SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?)""",
                args(me, other, other, me), (rs, n) -> new Relationship(rs.getBoolean(1), rs.getBoolean(2))).getFirst();
    }

    public List<UserSummary> mutuals(long me, long other) {
        return jdbc.query("""
                SELECT u.id, u.username, u.display_name, u.avatar_key
                FROM follows a
                JOIN follows b ON b.follower_id = a.followee_id AND b.followee_id = ?
                JOIN users u ON u.id = a.followee_id
                WHERE a.follower_id = ? ORDER BY u.id LIMIT 20""", args(other, me), Rows.USER_SUMMARY);
    }

    public List<Suggestion> suggestions(long me) {
        return jdbc.query("""
                SELECT u.id, u.username, u.display_name, u.avatar_key, count(*) AS mutual_count
                FROM follows f1
                JOIN follows f2 ON f2.follower_id = f1.followee_id
                JOIN users u ON u.id = f2.followee_id
                WHERE f1.follower_id = ? AND f2.followee_id <> ?
                  AND NOT EXISTS (SELECT 1 FROM follows f3 WHERE f3.follower_id = ? AND f3.followee_id = f2.followee_id)
                GROUP BY u.id ORDER BY mutual_count DESC, u.id ASC LIMIT 10""", args(me, me, me),
                (rs, n) -> new Suggestion(Rows.summary(rs, "id"), rs.getLong("mutual_count")));
    }

    public Optional<UserStats> stats(long userId) {
        record Head(long posts, long followers, long following, long likes, long comments) {}
        Optional<Head> head = jdbc.query("""
                SELECT u.post_count, u.follower_count, u.following_count,
                       COALESCE((SELECT sum(like_count)    FROM posts WHERE user_id = u.id), 0) AS likes_received,
                       COALESCE((SELECT sum(comment_count) FROM posts WHERE user_id = u.id), 0) AS comments_received
                FROM users u WHERE u.id = ?""", args(userId),
                (rs, n) -> new Head(rs.getLong(1), rs.getLong(2), rs.getLong(3), rs.getLong(4), rs.getLong(5)))
                .stream().findFirst();
        if (head.isEmpty()) {
            return Optional.empty();
        }
        List<TagCount> tags = jdbc.query("""
                SELECT h.tag, count(*) AS c FROM post_hashtags ph
                JOIN posts p ON p.id = ph.post_id JOIN hashtags h ON h.id = ph.hashtag_id
                WHERE p.user_id = ? GROUP BY h.tag ORDER BY c DESC, h.tag ASC LIMIT 5""", args(userId),
                (rs, n) -> new TagCount(rs.getString(1), rs.getLong(2)));
        Head h = head.get();
        return Optional.of(new UserStats(userId, h.posts(), h.followers(), h.following(), h.likes(), h.comments(), tags));
    }

    /** {@code escapedPrefix} must already have LIKE wildcards escaped. */
    public List<UserSummary> searchByPrefix(String escapedPrefix) {
        return jdbc.query("""
                SELECT id, username, display_name, avatar_key FROM users
                WHERE lower(username) LIKE lower(?) || '%' ORDER BY lower(username) LIMIT 20""",
                args(escapedPrefix), Rows.USER_SUMMARY);
    }

    public List<UserPublic> leaderboard() {
        return jdbc.query("SELECT " + USER_COLS + " FROM users ORDER BY follower_count DESC, id ASC LIMIT 20",
                Rows.USER_PUBLIC);
    }

    /** Posts per UTC day, index 0 = 29 days ago, index 29 = today. */
    public int[] activity(long userId) {
        int[] counts = new int[30];
        jdbc.query("""
                SELECT ((now() AT TIME ZONE 'UTC')::date - (created_at AT TIME ZONE 'UTC')::date) AS days_ago, count(*) AS n
                FROM posts
                WHERE user_id = ? AND created_at >= (((now() AT TIME ZONE 'UTC')::date - 29)::timestamp AT TIME ZONE 'UTC')
                GROUP BY 1""", args(userId), rs -> {
                    int daysAgo = rs.getInt(1);
                    if (daysAgo >= 0 && daysAgo <= 29) {
                        counts[29 - daysAgo] = (int) rs.getLong(2);
                    }
                });
        return counts;
    }
}
