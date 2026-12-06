package bench.social.web;

import bench.social.error.ApiException;
import java.util.regex.Pattern;

/** Text validation: lengths in Unicode code points (SPEC §2). */
public final class Text {

    private Text() {}

    public static final Pattern USERNAME = Pattern.compile("^[A-Za-z0-9_]{3,30}$");
    public static final Pattern EMAIL = Pattern.compile("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$");
    public static final Pattern SEARCH_USER = Pattern.compile("^[A-Za-z0-9_]{1,30}$");
    public static final Pattern TAG = Pattern.compile("^[A-Za-z0-9_]{1,50}$");

    public static int length(String s) {
        return s.codePointCount(0, s.length());
    }

    /** Trims, then checks min..max code points. */
    public static String trimmed(String s, int min, int max, String field) {
        String t = s.strip();
        int n = length(t);
        if (n < min || n > max) {
            throw ApiException.badRequest(field + " must be " + min + ".." + max + " characters");
        }
        return t;
    }

    /** Checks min..max code points without trimming (passwords). */
    public static String sized(String s, int min, int max, String field) {
        int n = length(s);
        if (n < min || n > max) {
            throw ApiException.badRequest(field + " must be " + min + ".." + max + " characters");
        }
        return s;
    }
}
