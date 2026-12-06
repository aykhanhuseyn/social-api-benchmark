package bench.social.dto;

import java.util.List;

/**
 * JSON objects of SPEC §3. Component names are camelCase; Jackson writes them snake_case.
 * Nullable values are written as JSON null (never omitted). Timestamps are pre-formatted strings.
 */
public final class Dto {

    private Dto() {}

    public record UserSummary(long id, String username, String displayName, String avatarUrl) {}

    public record UserPublic(long id, String username, String displayName, String avatarUrl, String bio,
                             int followerCount, int followingCount, int postCount, String createdAt) {}

    public record Me(long id, String username, String displayName, String avatarUrl, String bio,
                     int followerCount, int followingCount, int postCount, String createdAt, String email) {}

    public record MediaSummary(long id, String url, String thumbUrl, int width, int height) {}

    public record Media(long id, String url, String thumbUrl, int width, int height, String contentType,
                        int size, String createdAt) {}

    public record Post(long id, String body, String createdAt, String updatedAt, UserSummary author,
                       MediaSummary media, int likeCount, int commentCount, boolean likedByMe,
                       boolean bookmarkedByMe) {}

    public record PublicPost(long id, String body, String createdAt, String updatedAt, UserSummary author,
                             MediaSummary media, int likeCount, int commentCount) {}

    public record Comment(long id, long postId, UserSummary author, String body, String createdAt) {}

    public record Notification(long id, String type, UserSummary actor, Long postId, String createdAt,
                               boolean read) {}

    public record Message(long id, long senderId, long recipientId, String body, String createdAt,
                          String readAt) {}

    public record Page<T>(List<T> items, Long nextCursor) {}

    public record Items<T>(List<T> items) {}

    public record Token(String token) {}

    public record AuthResult(String token, Me user) {}

    public record Relationship(boolean following, boolean followedBy) {}

    public record Suggestion(UserSummary user, long mutualCount) {}

    public record TagCount(String tag, long count) {}

    public record UserStats(long userId, long posts, long followers, long following, long likesReceived,
                            long commentsReceived, List<TagCount> topHashtags) {}

    public record HashtagCount(String tag, long postCount) {}

    public record Conversation(UserSummary user, Message lastMessage, long unreadCount) {}

    public record Count(long count) {}

    public record Stats(long users, long posts, long comments, long likes, long follows, String generatedAt) {}

    public record Status(String status) {}
}
