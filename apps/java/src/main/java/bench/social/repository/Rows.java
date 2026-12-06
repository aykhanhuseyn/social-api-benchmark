package bench.social.repository;

import bench.social.dto.Dto.Me;
import bench.social.dto.Dto.MediaSummary;
import bench.social.dto.Dto.Page;
import bench.social.dto.Dto.Post;
import bench.social.dto.Dto.PublicPost;
import bench.social.dto.Dto.UserPublic;
import bench.social.dto.Dto.UserSummary;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Types;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.List;
import java.util.function.ToLongFunction;
import org.springframework.jdbc.core.PreparedStatementSetter;
import org.springframework.jdbc.core.RowMapper;

/** Row mapping and parameter binding shared by the repositories. */
public final class Rows {

    private Rows() {}

    /** SPEC §2: UTC, milliseconds (truncated), trailing Z. */
    public static final DateTimeFormatter ISO_MILLIS =
            DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC);

    public static String iso(Instant t) {
        return ISO_MILLIS.format(t);
    }

    public static String ts(ResultSet rs, String col) throws SQLException {
        OffsetDateTime t = rs.getObject(col, OffsetDateTime.class);
        return t == null ? null : ISO_MILLIS.format(t);
    }

    public static OffsetDateTime odt(ResultSet rs, String col) throws SQLException {
        return rs.getObject(col, OffsetDateTime.class);
    }

    public static String avatarUrl(long userId, String avatarKey) {
        return avatarKey == null ? null : "/api/users/" + userId + "/avatar";
    }

    public static MediaSummary mediaSummary(long id, int width, int height) {
        return new MediaSummary(id, "/api/media/" + id + "/raw", "/api/media/" + id + "/thumb", width, height);
    }

    /** UserSummary from columns {@code idCol, username, display_name, avatar_key}. */
    public static UserSummary summary(ResultSet rs, String idCol) throws SQLException {
        long id = rs.getLong(idCol);
        return new UserSummary(id, rs.getString("username"), rs.getString("display_name"),
                avatarUrl(id, rs.getString("avatar_key")));
    }

    public static final RowMapper<UserSummary> USER_SUMMARY = (rs, n) -> summary(rs, "id");

    public static final String USER_COLS =
            "id, username, email, display_name, bio, avatar_key, follower_count, following_count, post_count, created_at";

    public static final RowMapper<UserPublic> USER_PUBLIC = (rs, n) -> {
        long id = rs.getLong("id");
        return new UserPublic(id, rs.getString("username"), rs.getString("display_name"),
                avatarUrl(id, rs.getString("avatar_key")), rs.getString("bio"), rs.getInt("follower_count"),
                rs.getInt("following_count"), rs.getInt("post_count"), ts(rs, "created_at"));
    };

    public static final RowMapper<Me> ME = (rs, n) -> {
        long id = rs.getLong("id");
        return new Me(id, rs.getString("username"), rs.getString("display_name"),
                avatarUrl(id, rs.getString("avatar_key")), rs.getString("bio"), rs.getInt("follower_count"),
                rs.getInt("following_count"), rs.getInt("post_count"), ts(rs, "created_at"), rs.getString("email"));
    };

    private static MediaSummary postMedia(ResultSet rs) throws SQLException {
        long mediaId = rs.getLong("media_id");
        if (rs.wasNull()) {
            return null;
        }
        return mediaSummary(mediaId, rs.getInt("media_width"), rs.getInt("media_height"));
    }

    /** Maps the SPEC §8 post projection. */
    public static final RowMapper<Post> POST = (rs, n) -> new Post(
            rs.getLong("id"), rs.getString("body"), ts(rs, "created_at"), ts(rs, "updated_at"),
            summary(rs, "author_id"), postMedia(rs), rs.getInt("like_count"), rs.getInt("comment_count"),
            rs.getBoolean("liked_by_me"), rs.getBoolean("bookmarked_by_me"));

    public static final RowMapper<PublicPost> PUBLIC_POST = (rs, n) -> new PublicPost(
            rs.getLong("id"), rs.getString("body"), ts(rs, "created_at"), ts(rs, "updated_at"),
            summary(rs, "author_id"), postMedia(rs), rs.getInt("like_count"), rs.getInt("comment_count"));

    /**
     * Positional binder. {@code null} is bound as BIGINT (all nullable parameters that go through
     * this helper are bigint: cursors and media ids). String[] is bound as text[].
     */
    public static PreparedStatementSetter args(Object... args) {
        return ps -> bind(ps, args);
    }

    static void bind(PreparedStatement ps, Object... args) throws SQLException {
        for (int i = 0; i < args.length; i++) {
            Object a = args[i];
            int idx = i + 1;
            if (a == null) {
                ps.setNull(idx, Types.BIGINT);
            } else if (a instanceof Long l) {
                ps.setLong(idx, l);
            } else if (a instanceof Integer v) {
                ps.setInt(idx, v);
            } else if (a instanceof String s) {
                ps.setString(idx, s);
            } else if (a instanceof String[] arr) {
                ps.setArray(idx, ps.getConnection().createArrayOf("text", arr));
            } else {
                ps.setObject(idx, a);
            }
        }
    }

    /** SPEC §2.2: next_cursor = cursor of the last item when the page is full, else null. */
    public static <T> Page<T> page(List<T> items, int limit, ToLongFunction<T> cursor) {
        Long next = items.size() == limit && !items.isEmpty() ? cursor.applyAsLong(items.get(items.size() - 1)) : null;
        return new Page<>(items, next);
    }
}
