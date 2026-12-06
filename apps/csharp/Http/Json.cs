using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;
using SocialApi.Models;

namespace SocialApi.Http;

/// <summary>
/// The JSON context used everywhere. Same settings as the source-generation attribute below, plus
/// relaxed escaping: non-ASCII text (e.g. emoji in post bodies) is written as UTF-8, not \uXXXX.
/// Responses are application/json (never HTML), so HTML-sensitive characters need no escaping.
/// </summary>
public static class Json
{
    public static readonly AppJson Ctx = new(new JsonSerializerOptions
    {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
        DefaultIgnoreCondition = JsonIgnoreCondition.Never,
        NumberHandling = JsonNumberHandling.Strict,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Converters = { new UtcDateTimeConverter() },
    });
}

/// <summary>Writes UTC timestamps as <c>yyyy-MM-ddTHH:mm:ss.fffZ</c> (microseconds truncated, SPEC §2).</summary>
public sealed class UtcDateTimeConverter : JsonConverter<DateTime>
{
    public override DateTime Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        => reader.GetDateTime().ToUniversalTime();

    public override void Write(Utf8JsonWriter writer, DateTime value, JsonSerializerOptions options)
    {
        Span<byte> buf = stackalloc byte[24];
        Format(value, buf);
        writer.WriteStringValue(buf);
    }

    /// <summary>Formats into exactly 24 ASCII bytes.</summary>
    public static void Format(DateTime value, Span<byte> buf)
    {
        if (value.Kind == DateTimeKind.Local) value = value.ToUniversalTime();
        Put(buf, 0, value.Year, 4); buf[4] = (byte)'-';
        Put(buf, 5, value.Month, 2); buf[7] = (byte)'-';
        Put(buf, 8, value.Day, 2); buf[10] = (byte)'T';
        Put(buf, 11, value.Hour, 2); buf[13] = (byte)':';
        Put(buf, 14, value.Minute, 2); buf[16] = (byte)':';
        Put(buf, 17, value.Second, 2); buf[19] = (byte)'.';
        Put(buf, 20, value.Millisecond, 3); buf[23] = (byte)'Z';
    }

    public static string ToIso(DateTime value)
    {
        Span<byte> buf = stackalloc byte[24];
        Format(value, buf);
        return System.Text.Encoding.ASCII.GetString(buf);
    }

    private static void Put(Span<byte> buf, int offset, int value, int digits)
    {
        for (var i = digits - 1; i >= 0; i--)
        {
            buf[offset + i] = (byte)('0' + value % 10);
            value /= 10;
        }
    }
}

[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.SnakeCaseLower,
    DefaultIgnoreCondition = JsonIgnoreCondition.Never,
    NumberHandling = JsonNumberHandling.Strict,
    Converters = [typeof(UtcDateTimeConverter)])]
[JsonSerializable(typeof(UserSummary))]
[JsonSerializable(typeof(UserPublic))]
[JsonSerializable(typeof(Me))]
[JsonSerializable(typeof(Media))]
[JsonSerializable(typeof(Post))]
[JsonSerializable(typeof(Comment))]
[JsonSerializable(typeof(Message))]
[JsonSerializable(typeof(Page<Post>))]
[JsonSerializable(typeof(Page<UserSummary>))]
[JsonSerializable(typeof(Page<Comment>))]
[JsonSerializable(typeof(Page<Notification>))]
[JsonSerializable(typeof(Page<Message>))]
[JsonSerializable(typeof(ItemList<UserSummary>))]
[JsonSerializable(typeof(ItemList<Suggestion>))]
[JsonSerializable(typeof(ItemList<PublicPost>))]
[JsonSerializable(typeof(ItemList<TrendingTag>))]
[JsonSerializable(typeof(ItemList<ConversationItem>))]
[JsonSerializable(typeof(ItemList<UserPublic>))]
[JsonSerializable(typeof(AuthResponse))]
[JsonSerializable(typeof(TokenResponse))]
[JsonSerializable(typeof(Relationship))]
[JsonSerializable(typeof(UserStats))]
[JsonSerializable(typeof(CountResponse))]
[JsonSerializable(typeof(GlobalStats))]
[JsonSerializable(typeof(StatusResponse))]
[JsonSerializable(typeof(ErrorResponse))]
[JsonSerializable(typeof(RegisterRequest))]
[JsonSerializable(typeof(LoginRequest))]
[JsonSerializable(typeof(PatchMeRequest))]
[JsonSerializable(typeof(PasswordRequest))]
[JsonSerializable(typeof(CreatePostRequest))]
[JsonSerializable(typeof(BodyRequest))]
public sealed partial class AppJson : JsonSerializerContext;
