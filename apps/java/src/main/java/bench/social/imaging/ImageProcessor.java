package bench.social.imaging;

import bench.social.config.CpuPool;
import bench.social.error.ApiException;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.Iterator;
import javax.imageio.IIOImage;
import javax.imageio.ImageIO;
import javax.imageio.ImageReader;
import javax.imageio.ImageWriteParam;
import javax.imageio.ImageWriter;
import javax.imageio.stream.ImageInputStream;
import javax.imageio.stream.ImageOutputStream;
import org.springframework.stereotype.Component;

/**
 * Upload validation and resizing (SPEC §7, §7.1, §7.2). Type from magic bytes, dimensions read
 * from the header before the full decode, decode + resample + encode on the CPU pool.
 */
@Component
public class ImageProcessor {

    public static final int MAX_DIMENSION = 4096;

    public enum Kind {
        JPEG("image/jpeg", "jpg", "jpeg"),
        PNG("image/png", "png", "png");

        public final String contentType;
        public final String extension;
        final String formatName;

        Kind(String contentType, String extension, String formatName) {
            this.contentType = contentType;
            this.extension = extension;
            this.formatName = formatName;
        }
    }

    /** Result: the original's type and dimensions plus the derived JPEG (thumbnail or avatar). */
    public record Processed(Kind kind, int width, int height, byte[] derivedJpeg) {}

    private final CpuPool cpu;

    public ImageProcessor(CpuPool cpu) {
        this.cpu = cpu;
    }

    /** JPEG (FF D8 FF) or PNG (89 50 4E 47 0D 0A 1A 0A); anything else is 415. */
    public static Kind sniff(byte[] d) {
        if (d.length >= 3 && (d[0] & 0xff) == 0xFF && (d[1] & 0xff) == 0xD8 && (d[2] & 0xff) == 0xFF) {
            return Kind.JPEG;
        }
        if (d.length >= 8 && (d[0] & 0xff) == 0x89 && d[1] == 0x50 && d[2] == 0x4E && d[3] == 0x47
                && d[4] == 0x0D && d[5] == 0x0A && d[6] == 0x1A && d[7] == 0x0A) {
            return Kind.PNG;
        }
        throw ApiException.unsupportedMedia("only JPEG and PNG are accepted");
    }

    /** §7.1: fit inside 320x320, keep aspect ratio, never upscale, alpha on white, JPEG q80. */
    public Processed thumbnail(byte[] data) {
        Kind kind = sniff(data);
        return cpu.call(() -> {
            BufferedImage img = decode(data, kind);
            int w = img.getWidth();
            int h = img.getHeight();
            double scale = Math.min(1.0, Math.min(320.0 / w, 320.0 / h));
            int tw = Math.max(1, (int) Math.round(w * scale));
            int th = Math.max(1, (int) Math.round(h * scale));
            BufferedImage thumb = resample(img, 0, 0, w, h, tw, th);
            return new Processed(kind, w, h, jpeg(thumb, 0.80f));
        });
    }

    /** §7.2: center-crop to a square, resize to 128x128, JPEG q85. */
    public Processed avatar(byte[] data) {
        Kind kind = sniff(data);
        return cpu.call(() -> {
            BufferedImage img = decode(data, kind);
            int w = img.getWidth();
            int h = img.getHeight();
            int side = Math.min(w, h);
            int sx = (w - side) / 2;
            int sy = (h - side) / 2;
            BufferedImage out = resample(img, sx, sy, side, side, 128, 128);
            return new Processed(kind, w, h, jpeg(out, 0.85f));
        });
    }

    private static BufferedImage decode(byte[] data, Kind kind) {
        ImageReader reader = null;
        try (ImageInputStream iis = ImageIO.createImageInputStream(new ByteArrayInputStream(data))) {
            Iterator<ImageReader> it = ImageIO.getImageReadersByFormatName(kind.formatName);
            if (!it.hasNext() || iis == null) {
                throw new IOException("no ImageIO reader for " + kind);
            }
            reader = it.next();
            reader.setInput(iis, true, true);
            // Decompression-bomb guard: header only, before the full decode.
            int w = reader.getWidth(0);
            int h = reader.getHeight(0);
            if (w <= 0 || h <= 0) {
                throw ApiException.badRequest("corrupt image");
            }
            if (w > MAX_DIMENSION || h > MAX_DIMENSION) {
                throw ApiException.badRequest("image too large (max 4096x4096)");
            }
            BufferedImage img = reader.read(0);
            if (img == null) {
                throw ApiException.badRequest("corrupt image");
            }
            return img;
        } catch (ApiException e) {
            throw e;
        } catch (Exception e) {
            // IOException, IIOException and the runtime exceptions decoders throw on bad data
            throw ApiException.badRequest("corrupt image");
        } finally {
            if (reader != null) {
                reader.dispose();
            }
        }
    }

    /**
     * Crops (sx, sy, sw, sh) and resizes to tw x th. Composites alpha on white. Downscaling is done
     * in bilinear halving steps (then one final bilinear step), which avoids the aliasing of a
     * single large bilinear step.
     */
    static BufferedImage resample(BufferedImage src, int sx, int sy, int sw, int sh, int tw, int th) {
        BufferedImage cur = src;
        int cx = sx;
        int cy = sy;
        int cw = sw;
        int ch = sh;
        boolean first = true;
        do {
            int nw;
            int nh;
            if (cw / 2 >= tw && ch / 2 >= th) {
                nw = cw / 2;
                nh = ch / 2;
            } else {
                nw = tw;
                nh = th;
            }
            BufferedImage next = new BufferedImage(nw, nh, BufferedImage.TYPE_INT_RGB);
            Graphics2D g = next.createGraphics();
            try {
                if (first) {
                    g.setColor(Color.WHITE);
                    g.fillRect(0, 0, nw, nh);
                }
                g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR);
                g.setRenderingHint(RenderingHints.KEY_RENDERING, RenderingHints.VALUE_RENDER_QUALITY);
                g.drawImage(cur, 0, 0, nw, nh, cx, cy, cx + cw, cy + ch, null);
            } finally {
                g.dispose();
            }
            cur = next;
            cx = 0;
            cy = 0;
            cw = nw;
            ch = nh;
            first = false;
        } while (cw != tw || ch != th);
        return cur;
    }

    static byte[] jpeg(BufferedImage img, float quality) throws IOException {
        ImageWriter writer = ImageIO.getImageWritersByFormatName("jpeg").next();
        try {
            ImageWriteParam p = writer.getDefaultWriteParam();
            p.setCompressionMode(ImageWriteParam.MODE_EXPLICIT);
            p.setCompressionQuality(quality);
            ByteArrayOutputStream bos = new ByteArrayOutputStream(16 * 1024);
            try (ImageOutputStream ios = ImageIO.createImageOutputStream(bos)) {
                writer.setOutput(ios);
                writer.write(null, new IIOImage(img, null, null), p);
            }
            return bos.toByteArray();
        } finally {
            writer.dispose();
        }
    }

    /**
     * SPEC §7: zlib level 6 for every app. The JDK PNG writer maps an explicit quality q to deflate
     * level (int) (9 * (1 - q)); q = 0.33 gives level 6 (its default would be level 4).
     */
    private static final float PNG_QUALITY_LEVEL_6 = 0.33f;

    public static byte[] png(BufferedImage img) {
        ImageWriter writer = ImageIO.getImageWritersByFormatName("png").next();
        try {
            ImageWriteParam p = writer.getDefaultWriteParam();
            p.setCompressionMode(ImageWriteParam.MODE_EXPLICIT);
            p.setCompressionQuality(PNG_QUALITY_LEVEL_6);
            ByteArrayOutputStream bos = new ByteArrayOutputStream(4 * 1024);
            try (ImageOutputStream ios = ImageIO.createImageOutputStream(bos)) {
                writer.setOutput(ios);
                writer.write(null, new IIOImage(img, null, null), p);
            }
            return bos.toByteArray();
        } catch (IOException e) {
            throw new IllegalStateException(e);
        } finally {
            writer.dispose();
        }
    }
}
