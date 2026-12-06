package bench.social.pdf;

import bench.social.dto.Dto.Me;
import bench.social.repository.PostRepository.ExportPost;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import org.apache.pdfbox.pdfwriter.compress.CompressParameters;
import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.pdmodel.PDPage;
import org.apache.pdfbox.pdmodel.PDPageContentStream;
import org.apache.pdfbox.pdmodel.common.PDRectangle;
import org.apache.pdfbox.pdmodel.font.PDType1Font;
import org.apache.pdfbox.pdmodel.font.Standard14Fonts;
import bench.social.repository.Rows;

/**
 * SPEC §7.5: A4 portrait, 50 pt margins, built-in Helvetica, characters outside Latin-1 become '?'.
 * One instance per export (not thread safe).
 */
public final class PdfExporter {

    private static final float MARGIN = 50f;
    private static final PDRectangle PAGE = PDRectangle.A4;
    private static final float WIDTH = PAGE.getWidth() - 2 * MARGIN;
    private static final DateTimeFormatter META_TIME =
            DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm").withZone(ZoneOffset.UTC);

    private final PDDocument doc = new PDDocument();
    private final PDType1Font font = new PDType1Font(Standard14Fonts.FontName.HELVETICA);
    private PDPageContentStream cs;
    private float y;

    private PdfExporter() {}

    public static byte[] export(Me me, List<ExportPost> posts) {
        PdfExporter e = new PdfExporter();
        try {
            return e.build(me, posts);
        } catch (IOException ex) {
            throw new IllegalStateException("pdf generation failed", ex);
        } finally {
            try {
                e.doc.close();
            } catch (IOException ignored) {
                // nothing to do
            }
        }
    }

    private byte[] build(Me me, List<ExportPost> posts) throws IOException {
        newPage();
        line("Social export: @" + me.username(), 18, 0f);
        y -= 6;
        line("Display name: " + me.displayName(), 11, 0f);
        wrapped("Bio: " + me.bio(), 11, 0f);
        line("Followers: " + me.followerCount(), 11, 0f);
        line("Following: " + me.followingCount(), 11, 0f);
        line("Posts: " + me.postCount(), 11, 0f);
        line("Generated: " + Rows.iso(Instant.now()), 11, 0f);
        y -= 10;
        line("Recent posts", 14, 0f);
        y -= 4;
        for (ExportPost p : posts) {
            y -= 6;
            String meta = META_TIME.format(p.createdAt()) + " UTC · " + p.likeCount() + " likes · "
                    + p.commentCount() + " comments";
            line(meta, 9, 0.42f);
            wrapped(p.body(), 11, 0f);
        }
        cs.close();
        ByteArrayOutputStream out = new ByteArrayOutputStream(32 * 1024);
        // Classic xref table, no object streams: the font dictionary (/BaseFont /Helvetica) stays
        // plain text, as in the output of the other implementations. Page content is still Flate-compressed.
        doc.save(out, CompressParameters.NO_COMPRESSION);
        return out.toByteArray();
    }

    private void newPage() throws IOException {
        if (cs != null) {
            cs.close();
        }
        PDPage page = new PDPage(PAGE);
        doc.addPage(page);
        cs = new PDPageContentStream(doc, page);
        y = PAGE.getHeight() - MARGIN;
    }

    /** One line of text; starts a new page when the line does not fit. */
    private void line(String text, float size, float gray) throws IOException {
        float lead = size * 1.3f;
        if (y - lead < MARGIN) {
            newPage();
        }
        y -= lead;
        cs.beginText();
        cs.setFont(font, size);
        cs.setNonStrokingColor(gray, gray, gray);
        cs.newLineAtOffset(MARGIN, y + size * 0.25f);
        cs.showText(sanitize(text).replace('\n', ' '));
        cs.endText();
    }

    /** Word-wrapped paragraph(s) at the page width. */
    private void wrapped(String text, float size, float gray) throws IOException {
        for (String para : sanitize(text).split("\n", -1)) {
            for (String l : wrap(para, size)) {
                line(l, size, gray);
            }
        }
    }

    private List<String> wrap(String para, float size) throws IOException {
        List<String> lines = new ArrayList<>();
        StringBuilder cur = new StringBuilder();
        for (String word : para.split(" ")) {
            if (word.isEmpty()) {
                continue;
            }
            String candidate = cur.isEmpty() ? word : cur + " " + word;
            if (width(candidate, size) <= WIDTH) {
                cur.setLength(0);
                cur.append(candidate);
                continue;
            }
            if (!cur.isEmpty()) {
                lines.add(cur.toString());
                cur.setLength(0);
            }
            // A single word wider than the page: break it by characters.
            String w = word;
            while (width(w, size) > WIDTH) {
                int n = w.length() - 1;
                while (n > 1 && width(w.substring(0, n), size) > WIDTH) {
                    n--;
                }
                lines.add(w.substring(0, n));
                w = w.substring(n);
            }
            cur.append(w);
        }
        if (!cur.isEmpty() || lines.isEmpty()) {
            lines.add(cur.toString());
        }
        return lines;
    }

    private float width(String s, float size) throws IOException {
        return font.getStringWidth(s) / 1000f * size;
    }

    /**
     * Keeps printable ASCII and Latin-1 (U+00A1..U+00FF); newlines kept for paragraph splitting;
     * other control characters become spaces; everything else becomes '?'.
     */
    static String sanitize(String s) {
        StringBuilder sb = new StringBuilder(s.length());
        s.codePoints().forEach(cp -> {
            if (cp == '\n') {
                sb.append('\n');
            } else if (cp == '\r' || cp == '\t') {
                sb.append(' ');
            } else if (cp >= 0x20 && cp <= 0x7E) {
                sb.append((char) cp);
            } else if (cp == 0xA0) {
                sb.append(' ');
            } else if (cp == 0xAD) {
                sb.append('-');
            } else if (cp >= 0xA1 && cp <= 0xFF) {
                sb.append((char) cp);
            } else if (cp < 0x20) {
                sb.append(' ');
            } else {
                sb.append('?');
            }
        });
        return sb.toString();
    }
}
