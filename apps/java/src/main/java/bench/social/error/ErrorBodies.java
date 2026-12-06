package bench.social.error;

import java.nio.charset.StandardCharsets;
import java.sql.SQLException;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;

/** Builds the SPEC §2.1 error body. Written as raw bytes so content negotiation can never fail. */
public final class ErrorBodies {

    private ErrorBodies() {}

    public static ResponseEntity<byte[]> of(int status, String code, String message) {
        return ResponseEntity.status(status).contentType(MediaType.APPLICATION_JSON).body(json(code, message));
    }

    public static ResponseEntity<byte[]> of(ApiException e) {
        return of(e.status(), e.code(), e.getMessage());
    }

    public static byte[] json(String code, String message) {
        StringBuilder sb = new StringBuilder(64 + message.length());
        sb.append("{\"error\":{\"code\":\"").append(code).append("\",\"message\":\"");
        escape(sb, message);
        sb.append("\"}}");
        return sb.toString().getBytes(StandardCharsets.UTF_8);
    }

    public static String codeFor(int status) {
        return switch (status) {
            case 400 -> "bad_request";
            case 401 -> "unauthorized";
            case 403 -> "forbidden";
            case 404, 405 -> "not_found";
            case 409 -> "conflict";
            case 413 -> "payload_too_large";
            case 415 -> "unsupported_media_type";
            case 429 -> "rate_limited";
            default -> "internal";
        };
    }

    /** SQLState of the first {@link SQLException} in the cause chain, or null. */
    public static String sqlState(Throwable t) {
        for (Throwable c = t; c != null; c = c.getCause()) {
            if (c instanceof SQLException se && se.getSQLState() != null) {
                return se.getSQLState();
            }
            if (c.getCause() == c) {
                break;
            }
        }
        return null;
    }

    private static void escape(StringBuilder sb, String s) {
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            switch (ch) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                default -> {
                    if (ch < 0x20) {
                        sb.append(String.format("\\u%04x", (int) ch));
                    } else {
                        sb.append(ch);
                    }
                }
            }
        }
    }
}
