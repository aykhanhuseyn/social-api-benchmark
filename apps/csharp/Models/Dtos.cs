namespace SocialApi.Models;

// ---------------------------------------------------------------- responses (SPEC §3)

public sealed record UserSummary(long Id, string Username, string DisplayName, string? AvatarUrl);

public class UserPublic
{
    public long Id { get; init; }
    public string Username { get; init; } = "";
    public string DisplayName { get; init; } = "";
    public string? AvatarUrl { get; init; }
    public string Bio { get; init; } = "";
    public int FollowerCount { get; init; }
    public int FollowingCount { get; init; }
    public int PostCount { get; init; }
    public DateTime CreatedAt { get; init; }
}

public sealed class Me : UserPublic
{
    public string Email { get; init; } = "";
}

public sealed record MediaSummary(long Id, string Url, string ThumbUrl, int Width, int Height);

public sealed record Media(
    long Id, string Url, string ThumbUrl, int Width, int Height,
    string ContentType, int Size, DateTime CreatedAt);

public sealed record Post(
    long Id, string Body, DateTime CreatedAt, DateTime? UpdatedAt,
    UserSummary Author, MediaSummary? Media,
    int LikeCount, int CommentCount, bool LikedByMe, bool BookmarkedByMe);

public sealed record PublicPost(
    long Id, string Body, DateTime CreatedAt, DateTime? UpdatedAt,
    UserSummary Author, MediaSummary? Media,
    int LikeCount, int CommentCount);

public sealed record Comment(long Id, long PostId, UserSummary Author, string Body, DateTime CreatedAt);

public sealed record Notification(long Id, string Type, UserSummary Actor, long? PostId, DateTime CreatedAt, bool Read);

public sealed record Message(long Id, long SenderId, long RecipientId, string Body, DateTime CreatedAt, DateTime? ReadAt);

public sealed record Page<T>(List<T> Items, long? NextCursor);

public sealed record ItemList<T>(List<T> Items);

public sealed record AuthResponse(string Token, Me User);

public sealed record TokenResponse(string Token);

public sealed record Relationship(bool Following, bool FollowedBy);

public sealed record Suggestion(UserSummary User, long MutualCount);

public sealed record TagCount(string Tag, long Count);

public sealed record UserStats(
    long UserId, int Posts, int Followers, int Following,
    long LikesReceived, long CommentsReceived, List<TagCount> TopHashtags);

public sealed record TrendingTag(string Tag, long PostCount);

public sealed record CountResponse(long Count);

public sealed record GlobalStats(long Users, long Posts, long Comments, long Likes, long Follows, DateTime GeneratedAt);

public sealed record ConversationItem(UserSummary User, Message LastMessage, long UnreadCount);

public sealed record StatusResponse(string Status);

public sealed record ErrorBody(string Code, string Message);

public sealed record ErrorResponse(ErrorBody Error);

// ---------------------------------------------------------------- requests

public sealed class RegisterRequest
{
    public string? Username { get; set; }
    public string? Email { get; set; }
    public string? Password { get; set; }
    public string? DisplayName { get; set; }
}

/// <summary>
/// Login body. Fields are raw JSON values so that a wrong JSON type (number, null, object) is a
/// failed login (401, SPEC §4) rather than a JSON binding error (400).
/// </summary>
public sealed class LoginRequest
{
    public System.Text.Json.JsonElement Username { get; set; }
    public System.Text.Json.JsonElement Password { get; set; }
}

public sealed class PatchMeRequest
{
    public string? DisplayName { get; set; }
    public string? Bio { get; set; }
}

public sealed class PasswordRequest
{
    public string? CurrentPassword { get; set; }
    public string? NewPassword { get; set; }
}

public sealed class CreatePostRequest
{
    public string? Body { get; set; }
    public long? MediaId { get; set; }
}

public sealed class BodyRequest
{
    public string? Body { get; set; }
}
