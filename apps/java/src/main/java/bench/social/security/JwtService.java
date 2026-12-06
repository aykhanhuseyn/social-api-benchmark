package bench.social.security;

import bench.social.config.AppEnv;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.Base64;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.stereotype.Component;

/**
 * Minimal HS256 JWT (SPEC §2.3). Only HS256 is accepted; signature compared in constant time;
 * {@code exp} checked with 30 s leeway; {@code sub} must be a positive int64. No DB lookups.
 */
@Component
public final class JwtService {

    private static final Base64.Encoder B64E = Base64.getUrlEncoder().withoutPadding();
    private static final Base64.Decoder B64D = Base64.getUrlDecoder();
    private static final String HEADER_B64 =
            B64E.encodeToString("{\"alg\":\"HS256\",\"typ\":\"JWT\"}".getBytes(StandardCharsets.US_ASCII));
    private static final long TTL_SECONDS = 86_400;
    private static final long LEEWAY_SECONDS = 30;
    private static final int MAX_TOKEN_LENGTH = 4096;

    private final Mac prototype;
    private final SecretKeySpec key;
    private final ObjectMapper mapper;

    public JwtService(AppEnv env, ObjectMapper mapper) throws GeneralSecurityException {
        this.key = new SecretKeySpec(env.jwtSecret().getBytes(StandardCharsets.UTF_8), "HmacSHA256");
        this.prototype = Mac.getInstance("HmacSHA256");
        this.prototype.init(key);
        this.mapper = mapper;
    }

    public String issue(long userId) {
        long iat = System.currentTimeMillis() / 1000;
        String payload = "{\"sub\":\"" + userId + "\",\"iat\":" + iat + ",\"exp\":" + (iat + TTL_SECONDS) + "}";
        String signingInput = HEADER_B64 + "." + B64E.encodeToString(payload.getBytes(StandardCharsets.US_ASCII));
        byte[] sig = mac().doFinal(signingInput.getBytes(StandardCharsets.US_ASCII));
        return signingInput + "." + B64E.encodeToString(sig);
    }

    /** @return the user id ({@code sub}) of a valid token, or -1 if the token is not valid. */
    public long verify(String token) {
        if (token == null || token.isEmpty() || token.length() > MAX_TOKEN_LENGTH) {
            return -1;
        }
        int d1 = token.indexOf('.');
        int d2 = d1 < 0 ? -1 : token.indexOf('.', d1 + 1);
        if (d1 <= 0 || d2 < 0 || d2 == d1 + 1 || token.indexOf('.', d2 + 1) >= 0) {
            return -1;
        }
        for (int i = 0; i < token.length(); i++) {
            char c = token.charAt(i);
            boolean ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
                    || c == '-' || c == '_' || c == '.';
            if (!ok) {
                return -1;
            }
        }
        try {
            // Fast path: our own tokens all use the same header segment.
            if (!token.startsWith(HEADER_B64) || d1 != HEADER_B64.length()) {
                JsonNode header = mapper.readTree(B64D.decode(token.substring(0, d1)));
                if (header == null || !header.isObject() || !"HS256".equals(header.path("alg").textValue())) {
                    return -1;
                }
            }
            // Compare the canonical base64url text of the expected signature with the given segment
            // (constant time). Comparing decoded bytes would also accept non-canonical encodings
            // (different unused low bits in the last character), i.e. several texts for one token.
            byte[] expected = B64E.encode(mac().doFinal(token.substring(0, d2).getBytes(StandardCharsets.US_ASCII)));
            byte[] given = token.substring(d2 + 1).getBytes(StandardCharsets.US_ASCII);
            if (!MessageDigest.isEqual(given, expected)) {
                return -1;
            }
            JsonNode payload = mapper.readTree(B64D.decode(token.substring(d1 + 1, d2)));
            if (payload == null || !payload.isObject()) {
                return -1;
            }
            JsonNode exp = payload.get("exp");
            if (exp == null || !exp.isNumber()) {
                return -1;
            }
            long now = System.currentTimeMillis() / 1000;
            if (exp.asLong() + LEEWAY_SECONDS <= now) {
                return -1;
            }
            JsonNode sub = payload.get("sub");
            if (sub == null || !sub.isTextual()) {
                return -1;
            }
            return parsePositiveLong(sub.textValue());
        } catch (IllegalArgumentException | IOException e) {
            return -1;
        }
    }

    private static long parsePositiveLong(String s) {
        if (s.isEmpty() || s.length() > 19) {
            return -1;
        }
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c < '0' || c > '9') {
                return -1;
            }
        }
        try {
            long v = Long.parseLong(s);
            return v > 0 ? v : -1;
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    /** Mac is not thread safe: clone the initialised prototype (cheap) for each use. */
    private Mac mac() {
        try {
            return (Mac) prototype.clone();
        } catch (CloneNotSupportedException e) {
            try {
                Mac m = Mac.getInstance("HmacSHA256");
                m.init(key);
                return m;
            } catch (GeneralSecurityException ex) {
                throw new IllegalStateException(ex);
            }
        }
    }
}
