package bench.social.imaging;

import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;

/** Pixel-exact identicon (SPEC §7.3) and activity chart (SPEC §7.4). Opaque 8-bit RGB PNGs. */
public final class GeneratedImages {

    private static final Color IDENTICON_BG = new Color(240, 240, 240);
    private static final Color AXIS = new Color(156, 163, 175);
    private static final Color BAR = new Color(59, 130, 246);

    private GeneratedImages() {}

    public static byte[] identicon(String username) {
        byte[] h;
        try {
            h = MessageDigest.getInstance("SHA-256").digest(username.toLowerCase(Locale.ROOT).getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
        BufferedImage img = new BufferedImage(250, 250, BufferedImage.TYPE_INT_RGB);
        Graphics2D g = img.createGraphics();
        try {
            g.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_OFF);
            g.setColor(IDENTICON_BG);
            g.fillRect(0, 0, 250, 250);
            g.setColor(new Color(h[0] & 0xff, h[1] & 0xff, h[2] & 0xff));
            for (int r = 0; r < 5; r++) {
                for (int c = 0; c < 3; c++) {
                    if ((h[3 + r * 3 + c] & 1) == 0) {
                        g.fillRect(c * 50, r * 50, 50, 50);
                        g.fillRect((4 - c) * 50, r * 50, 50, 50);
                    }
                }
            }
        } finally {
            g.dispose();
        }
        return ImageProcessor.png(img);
    }

    /** @param counts 30 values, index 0 = 29 days ago, index 29 = today */
    public static byte[] activity(int[] counts) {
        BufferedImage img = new BufferedImage(600, 200, BufferedImage.TYPE_INT_RGB);
        Graphics2D g = img.createGraphics();
        try {
            g.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_OFF);
            g.setColor(Color.WHITE);
            g.fillRect(0, 0, 600, 200);
            g.setColor(AXIS);
            g.fillRect(5, 190, 590, 1); // y = 190, x = 5..594
            long max = 0;
            for (int c : counts) {
                max = Math.max(max, c);
            }
            g.setColor(BAR);
            for (int i = 0; i < counts.length; i++) {
                int bh = max == 0 ? 0 : (int) ((counts[i] * 170L + max / 2) / max);
                if (bh > 0) {
                    g.fillRect(10 + 19 * i, 190 - bh, 15, bh); // y = 190-h .. 189
                }
            }
        } finally {
            g.dispose();
        }
        return ImageProcessor.png(img);
    }
}
