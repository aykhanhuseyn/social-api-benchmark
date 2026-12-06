package bench.social.web;

import bench.social.error.ApiException;

/** Path / query parameter parsing (SPEC §2, §2.2). Invalid values are 400. */
public final class Params {

    private Params() {}

    /** Path id: positive int64 (digits only). */
    public static long id(String raw) {
        long v = positiveLong(raw);
        if (v <= 0) {
            throw ApiException.badRequest("id must be a positive integer");
        }
        return v;
    }

    /** {@code ?limit=}: 1..100, default 20. */
    public static int limit(String raw) {
        if (raw == null) {
            return 20;
        }
        long v = positiveLong(raw);
        if (v < 1 || v > 100) {
            throw ApiException.badRequest("limit must be 1..100");
        }
        return (int) v;
    }

    /** {@code ?before=}: positive int64 or absent. */
    public static Long before(String raw) {
        if (raw == null) {
            return null;
        }
        long v = positiveLong(raw);
        if (v <= 0) {
            throw ApiException.badRequest("before must be a positive integer");
        }
        return v;
    }

    /** @return the value, or -1 when {@code raw} is not a plain decimal int64. */
    static long positiveLong(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > 19) {
            return -1;
        }
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c < '0' || c > '9') {
                return -1;
            }
        }
        try {
            return Long.parseLong(raw);
        } catch (NumberFormatException e) {
            return -1;
        }
    }
}
