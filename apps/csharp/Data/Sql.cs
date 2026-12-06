using Npgsql;
using SocialApi.Http;
using SocialApi.Infrastructure;
using SocialApi.Models;

namespace SocialApi.Data;

/// <summary>Reference SQL (SPEC §8) and row mapping. All SQL is parameterized.</summary>
public static class PostSql
{
    // $1 = me. Column order is relied on by ReadPost.
    private const string Projection = """
        SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
               u.id AS author_id, u.username, u.display_name, u.avatar_key,
               m.id AS media_id, m.width AS media_width, m.height AS media_height,
               EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = $1) AS liked_by_me,
               EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = $1) AS bookmarked_by_me
        FROM posts p
        JOIN users u ON u.id = p.user_id
        LEFT JOIN media m ON m.id = p.media_id

        """;

    /// <summary>$1 me, $2 post id.</summary>
    public const string ById = Projection + "WHERE p.id = $2";

    /// <summary>$1 me, $2 user id, $3 before, $4 limit.</summary>
    public const string ByUser = Projection +
        "WHERE p.user_id = $2 AND ($3::bigint IS NULL OR p.id < $3) ORDER BY p.id DESC LIMIT $4";

    /// <summary>$1 me, $2 before, $3 limit.</summary>
    /// <remarks>SPEC §8 fan-in: newest N post ids per followed user (and me) via posts_user_id, then merge.</remarks>
    public const string HomeFeed = """
        SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
               u.id AS author_id, u.username, u.display_name, u.avatar_key,
               m.id AS media_id, m.width AS media_width, m.height AS media_height,
               EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = $1) AS liked_by_me,
               EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = $1) AS bookmarked_by_me
        FROM (
          SELECT fp.id FROM (SELECT $1::bigint AS uid UNION ALL SELECT followee_id FROM follows WHERE follower_id = $1) f
          CROSS JOIN LATERAL (
            SELECT id FROM posts WHERE user_id = f.uid AND ($2::bigint IS NULL OR id < $2) ORDER BY id DESC LIMIT $3
          ) fp
          ORDER BY fp.id DESC LIMIT $3
        ) ids
        JOIN posts p ON p.id = ids.id
        JOIN users u ON u.id = p.user_id
        LEFT JOIN media m ON m.id = p.media_id
        ORDER BY p.id DESC
        """;

    /// <summary>$1 me, $2 before, $3 limit.</summary>
    public const string GlobalFeed = Projection +
        "WHERE ($2::bigint IS NULL OR p.id < $2) ORDER BY p.id DESC LIMIT $3";

    /// <summary>$1 me, $2 query, $3 before, $4 limit.</summary>
    public const string Search = Projection +
        "WHERE p.search @@ plainto_tsquery('english', $2) AND ($3::bigint IS NULL OR p.id < $3) ORDER BY p.id DESC LIMIT $4";

    /// <summary>$1 me, $2 tag, $3 before, $4 limit.</summary>
    public const string ByHashtag = Projection +
        "JOIN post_hashtags ph ON ph.post_id = p.id JOIN hashtags h ON h.id = ph.hashtag_id " +
        "WHERE h.tag = $2 AND ($3::bigint IS NULL OR p.id < $3) ORDER BY p.id DESC LIMIT $4";

    /// <summary>$1 me, $2 before, $3 limit.</summary>
    public const string MyLikes = Projection +
        "JOIN likes lk ON lk.post_id = p.id " +
        "WHERE lk.user_id = $1 AND ($2::bigint IS NULL OR p.id < $2) ORDER BY p.id DESC LIMIT $3";

    /// <summary>$1 me, $2 before, $3 limit.</summary>
    public const string MyBookmarks = Projection +
        "JOIN bookmarks bk ON bk.post_id = p.id " +
        "WHERE bk.user_id = $1 AND ($2::bigint IS NULL OR p.id < $2) ORDER BY p.id DESC LIMIT $3";

    public const string Trending = """
        SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
               u.id AS author_id, u.username, u.display_name, u.avatar_key,
               m.id AS media_id, m.width AS media_width, m.height AS media_height
        FROM posts p
        JOIN users u ON u.id = p.user_id
        LEFT JOIN media m ON m.id = p.media_id
        WHERE p.created_at > now() - interval '7 days'
        ORDER BY p.like_count DESC, p.id DESC LIMIT 20
        """;

    public static Post ReadPost(NpgsqlDataReader r) => new(
        Id: r.GetInt64(0),
        Body: r.GetString(1),
        CreatedAt: r.GetDateTime(2),
        UpdatedAt: r.IsDBNull(3) ? null : r.GetDateTime(3),
        Author: Users.Summary(r.GetInt64(6), r.GetString(7), r.GetString(8), r.IsDBNull(9) ? null : r.GetString(9)),
        Media: r.IsDBNull(10) ? null : Medias.Summary(r.GetInt64(10), r.GetInt32(11), r.GetInt32(12)),
        LikeCount: r.GetInt32(4),
        CommentCount: r.GetInt32(5),
        LikedByMe: r.GetBoolean(13),
        BookmarkedByMe: r.GetBoolean(14));

    public static PublicPost ReadPublicPost(NpgsqlDataReader r) => new(
        Id: r.GetInt64(0),
        Body: r.GetString(1),
        CreatedAt: r.GetDateTime(2),
        UpdatedAt: r.IsDBNull(3) ? null : r.GetDateTime(3),
        Author: Users.Summary(r.GetInt64(6), r.GetString(7), r.GetString(8), r.IsDBNull(9) ? null : r.GetString(9)),
        Media: r.IsDBNull(10) ? null : Medias.Summary(r.GetInt64(10), r.GetInt32(11), r.GetInt32(12)),
        LikeCount: r.GetInt32(4),
        CommentCount: r.GetInt32(5));

    /// <summary>Runs a Post[] page query and builds the cursor page (cursor = post id).</summary>
    public static async Task<Page<Post>> Page(NpgsqlCommand cmd, int limit, CancellationToken ct)
    {
        var items = new List<Post>(limit);
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct)) items.Add(ReadPost(r));
        }
        return new Page<Post>(items, items.Count == limit ? items[^1].Id : null);
    }

    public static async Task<Post?> One(NpgsqlCommand cmd, CancellationToken ct)
    {
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct) ? ReadPost(r) : null;
    }

    /// <summary>Inserts hashtags for a post (SPEC §5, §8). Tags are sorted to avoid deadlocks.</summary>
    public static async Task InsertHashtags(NpgsqlConnection conn, NpgsqlTransaction tx, long postId, string[] tags, CancellationToken ct)
    {
        if (tags.Length == 0) return;
        await using var cmd = conn.Cmd("""
            WITH t AS (
              INSERT INTO hashtags (tag) SELECT unnest($1::text[])
              ON CONFLICT (tag) DO UPDATE SET tag = EXCLUDED.tag RETURNING id
            ) INSERT INTO post_hashtags (post_id, hashtag_id) SELECT $2, id FROM t
            """, tx).P(tags).P(postId);
        await cmd.ExecuteNonQueryAsync(ct);
    }
}

public static class Users
{
    public const string PublicColumns =
        "id, username, email, display_name, bio, avatar_key, follower_count, following_count, post_count, created_at";

    public const string ById = "SELECT " + PublicColumns + " FROM users WHERE id = $1";
    public const string ByUsername = "SELECT " + PublicColumns + " FROM users WHERE lower(username) = lower($1)";

    public static string? AvatarUrl(long id, string? avatarKey)
        => avatarKey is null ? null : "/api/users/" + id.ToString(System.Globalization.CultureInfo.InvariantCulture) + "/avatar";

    public static UserSummary Summary(long id, string username, string displayName, string? avatarKey)
        => new(id, username, displayName, AvatarUrl(id, avatarKey));

    /// <summary>Reads 4 columns: id, username, display_name, avatar_key starting at <paramref name="o"/>.</summary>
    public static UserSummary ReadSummary(NpgsqlDataReader r, int o = 0)
        => Summary(r.GetInt64(o), r.GetString(o + 1), r.GetString(o + 2), r.IsDBNull(o + 3) ? null : r.GetString(o + 3));

    /// <summary>Reads <see cref="PublicColumns"/>.</summary>
    public static UserPublic ReadPublic(NpgsqlDataReader r)
    {
        var id = r.GetInt64(0);
        return new UserPublic
        {
            Id = id,
            Username = r.GetString(1),
            DisplayName = r.GetString(3),
            Bio = r.GetString(4),
            AvatarUrl = AvatarUrl(id, r.IsDBNull(5) ? null : r.GetString(5)),
            FollowerCount = r.GetInt32(6),
            FollowingCount = r.GetInt32(7),
            PostCount = r.GetInt32(8),
            CreatedAt = r.GetDateTime(9),
        };
    }

    /// <summary>Reads <see cref="PublicColumns"/> including email.</summary>
    public static Me ReadMe(NpgsqlDataReader r)
    {
        var id = r.GetInt64(0);
        return new Me
        {
            Id = id,
            Username = r.GetString(1),
            Email = r.GetString(2),
            DisplayName = r.GetString(3),
            Bio = r.GetString(4),
            AvatarUrl = AvatarUrl(id, r.IsDBNull(5) ? null : r.GetString(5)),
            FollowerCount = r.GetInt32(6),
            FollowingCount = r.GetInt32(7),
            PostCount = r.GetInt32(8),
            CreatedAt = r.GetDateTime(9),
        };
    }

    public static async Task<Me?> LoadMe(NpgsqlDataSource db, long id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand(ById).P(id);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct) ? ReadMe(r) : null;
    }

    /// <summary>Runs a UserSummary[] page query; cursor = user id.</summary>
    public static async Task<Page<UserSummary>> SummaryPage(NpgsqlCommand cmd, int limit, CancellationToken ct)
    {
        var items = new List<UserSummary>(limit);
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct)) items.Add(ReadSummary(r));
        }
        return new Page<UserSummary>(items, items.Count == limit ? items[^1].Id : null);
    }

    public static async Task<List<UserSummary>> SummaryList(NpgsqlCommand cmd, CancellationToken ct)
    {
        var items = new List<UserSummary>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) items.Add(ReadSummary(r));
        return items;
    }
}

public static class Medias
{
    public static MediaSummary Summary(long id, int width, int height)
    {
        var s = id.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return new MediaSummary(id, "/api/media/" + s + "/raw", "/api/media/" + s + "/thumb", width, height);
    }

    public static Media Full(long id, int width, int height, string contentType, int size, DateTime createdAt)
    {
        var s = id.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return new Media(id, "/api/media/" + s + "/raw", "/api/media/" + s + "/thumb", width, height, contentType, size, createdAt);
    }
}
