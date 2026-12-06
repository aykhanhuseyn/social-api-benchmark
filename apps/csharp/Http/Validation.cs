using System.Text.RegularExpressions;

namespace SocialApi.Http;

public static partial class Validation
{
    [GeneratedRegex("^[A-Za-z0-9_]{3,30}$", RegexOptions.CultureInvariant)]
    public static partial Regex Username();

    [GeneratedRegex(@"^[^@\s]+@[^@\s]+\.[^@\s]+$", RegexOptions.CultureInvariant)]
    public static partial Regex Email();

    [GeneratedRegex("^[A-Za-z0-9_]{1,30}$", RegexOptions.CultureInvariant)]
    public static partial Regex UserSearch();

    [GeneratedRegex("^[A-Za-z0-9_]{1,50}$", RegexOptions.CultureInvariant)]
    public static partial Regex Tag();

    [GeneratedRegex("#([A-Za-z0-9_]{1,50})", RegexOptions.CultureInvariant)]
    private static partial Regex HashtagInBody();

    /// <summary>Number of Unicode code points (SPEC §2: lengths are code points).</summary>
    public static int CodePoints(string s)
    {
        var n = s.Length;
        for (var i = 0; i < s.Length - 1; i++)
        {
            if (char.IsHighSurrogate(s[i]) && char.IsLowSurrogate(s[i + 1]))
            {
                n--;
                i++;
            }
        }
        return n;
    }

    /// <summary>
    /// SPEC §2: text with NUL (PostgreSQL rejects it) or that is not valid Unicode (a lone UTF-16
    /// surrogate, e.g. from a JSON "\ud800" escape; it cannot be encoded as UTF-8 for the DB) is
    /// not acceptable input. Invalid UTF-8 bytes never get here: the JSON reader rejects them and
    /// the URL decoder maps them to U+FFFD.
    /// </summary>
    public static bool IsCleanText(ReadOnlySpan<char> s)
    {
        if (s.Contains('\0')) return false;
        var i = s.IndexOfAnyInRange('\uD800', '\uDFFF');
        if (i < 0) return true; // fast path: no surrogates at all
        for (; i < s.Length; i++)
        {
            var c = s[i];
            if (!char.IsSurrogate(c)) continue;
            if (char.IsHighSurrogate(c) && i + 1 < s.Length && char.IsLowSurrogate(s[i + 1])) i++;
            else return false;
        }
        return true;
    }

    /// <summary>400 unless <see cref="IsCleanText"/>.</summary>
    public static string Clean(string value, string field)
        => IsCleanText(value) ? value : throw ApiException.BadRequest($"{field} contains invalid characters");

    /// <summary>Trims, then checks min..max code points. Returns the trimmed text.</summary>
    public static string Text(string? value, string field, int min, int max)
    {
        if (value is null) throw ApiException.BadRequest($"{field} is required");
        var t = Clean(value, field).Trim();
        var len = CodePoints(t);
        if (len < min || len > max)
            throw ApiException.BadRequest($"{field} must be {min}..{max} characters");
        return t;
    }

    /// <summary>Password: not trimmed, 8..72 code points.</summary>
    public static string Password(string? value, string field)
    {
        if (value is null) throw ApiException.BadRequest($"{field} is required");
        Clean(value, field);
        var len = CodePoints(value);
        if (len is < 8 or > 72) throw ApiException.BadRequest($"{field} must be 8..72 characters");
        return value;
    }

    /// <summary>Hashtags (SPEC §5): lower-case, unique, sorted ascending (ordinal), first 10.</summary>
    public static string[] Hashtags(string body)
    {
        SortedSet<string>? set = null;
        foreach (var m in HashtagInBody().EnumerateMatches(body))
        {
            set ??= new SortedSet<string>(StringComparer.Ordinal);
            // match = '#' + tag
            set.Add(body.Substring(m.Index + 1, m.Length - 1).ToLowerInvariant());
        }
        if (set is null) return [];
        return set.Take(10).ToArray();
    }
}
