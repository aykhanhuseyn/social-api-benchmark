using System.Buffers;
using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace SocialApi.Auth;

/// <summary>
/// Hand-rolled HS256 JWT (SPEC §2.3). Only alg=HS256 is accepted; signature compared in constant time;
/// exp checked with 30 s leeway; sub must be a positive int64 string.
/// </summary>
public sealed class Jwt(byte[] secret)
{
    public const int TtlSeconds = 86400;
    private const int LeewaySeconds = 30;

    // base64url({"alg":"HS256","typ":"JWT"})
    private static readonly byte[] HeaderB64 = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"u8.ToArray();

    private readonly byte[] _secret = secret;

    public string Issue(long userId)
    {
        var iat = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var payload = $"{{\"sub\":\"{userId}\",\"iat\":{iat},\"exp\":{iat + TtlSeconds}}}";
        var payloadBytes = Encoding.UTF8.GetBytes(payload);

        var payloadLen = Base64Url.GetEncodedLength(payloadBytes.Length);
        var signingLen = HeaderB64.Length + 1 + payloadLen;
        var total = signingLen + 1 + Base64Url.GetEncodedLength(HMACSHA256.HashSizeInBytes);

        var buf = new byte[total];
        HeaderB64.CopyTo(buf, 0);
        buf[HeaderB64.Length] = (byte)'.';
        Base64Url.EncodeToUtf8(payloadBytes, buf.AsSpan(HeaderB64.Length + 1));

        Span<byte> sig = stackalloc byte[HMACSHA256.HashSizeInBytes];
        HMACSHA256.HashData(_secret, buf.AsSpan(0, signingLen), sig);
        buf[signingLen] = (byte)'.';
        Base64Url.EncodeToUtf8(sig, buf.AsSpan(signingLen + 1));

        return Encoding.ASCII.GetString(buf);
    }

    /// <summary>Returns the user id, or 0 when the token is invalid.</summary>
    public long Verify(ReadOnlySpan<char> token)
    {
        if (token.Length is 0 or > 2048) return 0;

        var dot1 = token.IndexOf('.');
        if (dot1 <= 0) return 0;
        var rest = token[(dot1 + 1)..];
        var dot2Rel = rest.IndexOf('.');
        if (dot2Rel <= 0) return 0;
        var dot2 = dot1 + 1 + dot2Rel;
        if (token[(dot2 + 1)..].Contains('.')) return 0;

        // ASCII copy of the whole token (signing input = header.payload)
        Span<byte> ascii = stackalloc byte[token.Length];
        for (var i = 0; i < token.Length; i++)
        {
            var c = token[i];
            if (c > 127) return 0;
            ascii[i] = (byte)c;
        }

        // 1. header: alg must be HS256
        if (!CheckHeader(ascii[..dot1])) return 0;

        // 2. signature (constant time)
        Span<byte> expected = stackalloc byte[HMACSHA256.HashSizeInBytes];
        HMACSHA256.HashData(_secret, ascii[..dot2], expected);
        Span<byte> given = stackalloc byte[64];
        if (Base64Url.DecodeFromUtf8(ascii[(dot2 + 1)..], given, out _, out var sigLen) != OperationStatus.Done)
            return 0;
        if (sigLen != HMACSHA256.HashSizeInBytes
            || !CryptographicOperations.FixedTimeEquals(given[..sigLen], expected))
            return 0;

        // 3. payload: exp, sub
        var payloadB64 = ascii[(dot1 + 1)..dot2];
        var payload = ArrayPool<byte>.Shared.Rent(Base64Url.GetMaxDecodedLength(payloadB64.Length));
        try
        {
            if (Base64Url.DecodeFromUtf8(payloadB64, payload, out _, out var len) != OperationStatus.Done)
                return 0;
            return ReadClaims(payload.AsSpan(0, len));
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(payload);
        }
    }

    private static bool CheckHeader(ReadOnlySpan<byte> headerB64)
    {
        if (headerB64.SequenceEqual(HeaderB64)) return true; // fast path: our own header

        Span<byte> header = stackalloc byte[Base64Url.GetMaxDecodedLength(headerB64.Length)];
        if (Base64Url.DecodeFromUtf8(headerB64, header, out _, out var len) != OperationStatus.Done) return false;
        try
        {
            var reader = new Utf8JsonReader(header[..len]);
            if (!reader.Read() || reader.TokenType != JsonTokenType.StartObject) return false;
            var algOk = false;
            while (reader.Read() && reader.TokenType == JsonTokenType.PropertyName)
            {
                var isAlg = reader.ValueTextEquals("alg"u8);
                if (!reader.Read()) return false;
                if (isAlg)
                {
                    if (reader.TokenType != JsonTokenType.String || !reader.ValueTextEquals("HS256"u8)) return false;
                    algOk = true;
                }
                else
                {
                    reader.Skip();
                }
            }
            return algOk;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static long ReadClaims(ReadOnlySpan<byte> json)
    {
        long sub = 0;
        long? exp = null;
        Span<char> chars = stackalloc char[24];
        try
        {
            var reader = new Utf8JsonReader(json);
            if (!reader.Read() || reader.TokenType != JsonTokenType.StartObject) return 0;
            while (reader.Read() && reader.TokenType == JsonTokenType.PropertyName)
            {
                if (reader.ValueTextEquals("sub"u8))
                {
                    if (!reader.Read() || reader.TokenType != JsonTokenType.String) return 0;
                    if (reader.ValueSpan.Length > 20 || reader.ValueIsEscaped) return 0;
                    var n = Encoding.ASCII.GetChars(reader.ValueSpan, chars);
                    if (!Http.RequestHelpers.TryPositiveLong(chars[..n], out sub)) return 0;
                }
                else if (reader.ValueTextEquals("exp"u8))
                {
                    if (!reader.Read() || reader.TokenType != JsonTokenType.Number || !reader.TryGetInt64(out var e))
                        return 0;
                    exp = e;
                }
                else
                {
                    if (!reader.Read()) return 0;
                    reader.Skip();
                }
            }
        }
        catch (JsonException)
        {
            return 0;
        }

        if (sub <= 0 || exp is null) return 0;
        if (exp.Value + LeewaySeconds <= DateTimeOffset.UtcNow.ToUnixTimeSeconds()) return 0;
        return sub;
    }
}
