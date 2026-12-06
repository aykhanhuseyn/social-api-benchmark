using System.Globalization;
using System.Text;
using SocialApi.Models;
using UglyToad.PdfPig.Content;
using UglyToad.PdfPig.Core;
using UglyToad.PdfPig.Fonts.Standard14Fonts;
using UglyToad.PdfPig.Writer;

namespace SocialApi.Pdf;

/// <summary>
/// PDF export (SPEC §7.5) with PdfPig (<see cref="PdfDocumentBuilder"/>): A4 portrait, 50 pt margins,
/// the standard-14 font Helvetica (a font reference only, no font file is embedded). Lines are
/// word-wrapped with the library's own Helvetica metrics.
/// </summary>
public static class PdfExport
{
    public readonly record struct PostLine(string Body, DateTime CreatedAt, int LikeCount, int CommentCount);

    private const double Margin = 50;
    private static readonly PdfRectangle A4 = PageSizeOf(PageSize.A4);

    // Text color of the meta line (gray-500).
    private const byte GrayR = 107, GrayG = 114, GrayB = 128;

    /// <summary>
    /// Advance width at 1 pt for every char 0..255 that PdfPig's standard-14 Helvetica writer encodes
    /// correctly; NaN for every other char (written as '?').
    /// </summary>
    private static readonly double[] Widths = BuildWidths();

    public static byte[] Build(Me me, IReadOnlyList<PostLine> posts, DateTime generatedAt)
    {
        var builder = new PdfDocumentBuilder();
        var font = builder.AddStandard14Font(Standard14Font.Helvetica);
        var w = new Writer(builder, font);

        w.Line($"Social export: @{me.Username}", 18);
        w.Gap(6);
        w.Line($"Display name: {me.DisplayName}", 11);
        w.Wrapped($"Bio: {me.Bio}", 11);
        w.Line(string.Create(CultureInfo.InvariantCulture, $"Followers: {me.FollowerCount}"), 11);
        w.Line(string.Create(CultureInfo.InvariantCulture, $"Following: {me.FollowingCount}"), 11);
        w.Line(string.Create(CultureInfo.InvariantCulture, $"Posts: {me.PostCount}"), 11);
        w.Line($"Generated: {Http.UtcDateTimeConverter.ToIso(generatedAt)}", 11);
        w.Gap(10);
        w.Line("Recent posts", 14);
        w.Gap(4);

        foreach (var p in posts)
        {
            var meta = string.Create(CultureInfo.InvariantCulture,
                $"{p.CreatedAt:yyyy-MM-dd HH:mm} UTC \u00b7 {p.LikeCount} likes \u00b7 {p.CommentCount} comments");
            w.Line(meta, 9, gray: true);
            w.Wrapped(p.Body, 11);
            w.Gap(6);
        }

        return builder.Build();
    }

    /// <summary>Top-to-bottom text layout over PdfPig pages; starts a new page when the current one is full.</summary>
    private sealed class Writer(PdfDocumentBuilder builder, PdfDocumentBuilder.AddedFont font)
    {
        private static readonly double ContentWidth = A4.Width - 2 * Margin;

        private PdfPageBuilder? _page;
        private double _y;

        public void Gap(double pt) => _y -= pt;

        /// <summary>One line (no wrapping), cut at the content width.</summary>
        public void Line(string text, double size, bool gray = false)
        {
            var safe = ToFontText(text, keepNewlines: false);
            Emit(Fit(safe, size), size, gray);
        }

        /// <summary>Word-wrapped paragraph(s); '\n' starts a new paragraph.</summary>
        public void Wrapped(string text, double size)
        {
            var safe = ToFontText(text, keepNewlines: true);
            foreach (var paragraph in safe.Split('\n'))
            {
                foreach (var line in Wrap(paragraph, size)) Emit(line, size, gray: false);
            }
        }

        private void Emit(string text, double size, bool gray)
        {
            var lineHeight = size * 1.3;
            if (_page is null || _y - lineHeight < Margin)
            {
                _page = builder.AddPage(PageSize.A4);
                _y = A4.Height - Margin;
            }
            _y -= lineHeight;
            if (text.Length == 0) return; // empty paragraph: just the vertical space

            var baseline = _y + size * 0.25;
            if (gray) _page.SetTextAndFillColor(GrayR, GrayG, GrayB);
            _page.AddText(text, size, new PdfPoint(Margin, baseline), font);
            if (gray) _page.ResetColor();
        }

        private static string Fit(string text, double size)
        {
            if (Width(text, size) <= ContentWidth) return text;
            var end = text.Length;
            while (end > 0 && Width(text.AsSpan(0, end), size) > ContentWidth) end--;
            return text[..end];
        }

        private static List<string> Wrap(string paragraph, double size)
        {
            var lines = new List<string>();
            var words = paragraph.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (words.Length == 0)
            {
                lines.Add("");
                return lines;
            }

            var spaceWidth = Width(" ", size);
            var line = new StringBuilder();
            var lineWidth = 0.0;
            foreach (var word in words)
            {
                var wordWidth = Width(word, size);
                if (line.Length > 0 && lineWidth + spaceWidth + wordWidth <= ContentWidth)
                {
                    line.Append(' ').Append(word);
                    lineWidth += spaceWidth + wordWidth;
                    continue;
                }

                if (line.Length > 0)
                {
                    lines.Add(line.ToString());
                    line.Clear();
                    lineWidth = 0;
                }

                // A single word wider than the line: hard-break it.
                var rest = word.AsSpan();
                var restWidth = wordWidth;
                while (restWidth > ContentWidth)
                {
                    var end = 1;
                    var w = Width(rest[..1], size);
                    while (end < rest.Length && w + Width(rest.Slice(end, 1), size) <= ContentWidth)
                    {
                        w += Width(rest.Slice(end, 1), size);
                        end++;
                    }
                    lines.Add(rest[..end].ToString());
                    rest = rest[end..];
                    restWidth = Width(rest, size);
                }
                line.Append(rest);
                lineWidth = restWidth;
            }
            if (line.Length > 0) lines.Add(line.ToString());
            return lines;
        }
    }

    private static double Width(ReadOnlySpan<char> text, double size)
    {
        var total = 0.0;
        foreach (var c in text) total += Widths[c]; // text went through ToFontText: all chars are mapped
        return total * size;
    }

    /// <summary>
    /// Maps text to chars the font writer can show. SPEC: characters outside Latin-1 become '?'.
    /// PdfPig writes standard-14 fonts with /StandardEncoding, which has no glyphs for most accented
    /// Latin-1 letters (and PdfPig maps some of them to wrong glyphs), so those become '?' too.
    /// Tabs and no-break spaces become spaces, '\n' is kept only for wrapped text, other control
    /// characters become '?'.
    /// </summary>
    private static string ToFontText(string text, bool keepNewlines)
    {
        return string.Create(text.Length, (text, keepNewlines), static (dst, state) =>
        {
            var (src, keep) = state;
            for (var i = 0; i < src.Length; i++)
            {
                var c = src[i];
                dst[i] = c switch
                {
                    '\n' => keep ? '\n' : ' ',
                    '\t' or '\u00a0' or '\r' => ' ',
                    < '\u0100' when !double.IsNaN(Widths[c]) => c,
                    _ => '?', // includes each half of a surrogate pair (non-Latin-1 -> '?' per UTF-16 unit)
                };
            }
        });
    }

    private static double[] BuildWidths()
    {
        var widths = new double[256];
        Array.Fill(widths, double.NaN);

        // Chars verified to round-trip through PdfPig 0.1.16 (written, then read back as the same char):
        // all printable ASCII, plus these Latin-1 chars. Every other Latin-1 char is either rejected by
        // the writer or written as a different glyph of /StandardEncoding.
        var supported = new List<char>();
        for (var c = ' '; c <= '~'; c++) supported.Add(c);
        supported.AddRange("\u00a1\u00a2\u00a3\u00a4\u00a5\u00a7\u00a8\u00aa\u00ab\u00af\u00b4\u00b6\u00b7\u00b8\u00ba\u00bb\u00bf\u00c6\u00d8\u00df\u00e6\u00f8");

        // Advance widths come from the library itself (its Helvetica AFM metrics).
        var builder = new PdfDocumentBuilder();
        var font = builder.AddStandard14Font(Standard14Font.Helvetica);
        var page = builder.AddPage(PageSize.A4);
        foreach (var c in supported)
        {
            var letters = page.MeasureText(c.ToString(), 1, new PdfPoint(0, 0), font);
            widths[c] = letters[0].EndBaseLine.X - letters[0].StartBaseLine.X;
        }
        return widths;
    }

    private static PdfRectangle PageSizeOf(PageSize size)
    {
        var page = new PdfDocumentBuilder().AddPage(size);
        return page.PageSize;
    }
}
