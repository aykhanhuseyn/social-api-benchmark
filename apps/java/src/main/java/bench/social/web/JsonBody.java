package bench.social.web;

import bench.social.error.ApiException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import java.io.IOException;
import java.io.InputStream;
import java.util.Arrays;
import org.springframework.stereotype.Component;

/**
 * Reads a JSON object request body with the SPEC 64 KiB limit (413) and typed field access
 * (wrong type or bad JSON = 400). Unknown fields are ignored.
 */
@Component
public final class JsonBody {

    public static final int MAX_BYTES = 64 * 1024;

    private final ObjectMapper mapper;

    public JsonBody(ObjectMapper mapper) {
        this.mapper = mapper;
    }

    public Obj read(HttpServletRequest req) {
        long declared = req.getContentLengthLong();
        if (declared > MAX_BYTES) {
            throw ApiException.tooLarge("JSON body larger than 64 KiB");
        }
        byte[] data;
        try {
            data = readLimited(req.getInputStream());
        } catch (IOException e) {
            throw ApiException.badRequest("cannot read body");
        }
        if (data.length == 0) {
            throw ApiException.badRequest("JSON body required");
        }
        JsonNode root;
        try {
            root = mapper.readTree(data);
        } catch (IOException e) {
            throw ApiException.badRequest("invalid JSON");
        }
        if (root == null || !root.isObject()) {
            throw ApiException.badRequest("JSON body must be an object");
        }
        return new Obj(root);
    }

    private static byte[] readLimited(InputStream in) throws IOException {
        byte[] buf = new byte[1024];
        int len = 0;
        while (true) {
            if (len == buf.length) {
                if (buf.length > MAX_BYTES) {
                    throw ApiException.tooLarge("JSON body larger than 64 KiB");
                }
                buf = Arrays.copyOf(buf, Math.min(buf.length * 2, MAX_BYTES + 1));
            }
            int n = in.read(buf, len, buf.length - len);
            if (n < 0) {
                break;
            }
            len += n;
            if (len > MAX_BYTES) {
                throw ApiException.tooLarge("JSON body larger than 64 KiB");
            }
        }
        return Arrays.copyOf(buf, len);
    }

    /** A parsed JSON object. */
    public static final class Obj {
        private final JsonNode root;

        Obj(JsonNode root) {
            this.root = root;
        }

        /** String field; absent or null gives null; other types are 400. */
        public String optString(String name) {
            JsonNode n = root.get(name);
            if (n == null || n.isNull()) {
                return null;
            }
            if (!n.isTextual()) {
                throw ApiException.badRequest(name + " must be a string");
            }
            return n.textValue();
        }

        /** String field, or null when it is absent or not a string (no error). */
        public String rawString(String name) {
            JsonNode n = root.get(name);
            return n != null && n.isTextual() ? n.textValue() : null;
        }

        public String string(String name) {
            String s = optString(name);
            if (s == null) {
                throw ApiException.badRequest(name + " is required");
            }
            return s;
        }

        /** Positive integer field; absent or null gives null; other values are 400. */
        public Long optPositiveLong(String name) {
            JsonNode n = root.get(name);
            if (n == null || n.isNull()) {
                return null;
            }
            if (!n.isIntegralNumber() || !n.canConvertToLong() || n.longValue() <= 0) {
                throw ApiException.badRequest(name + " must be a positive integer");
            }
            return n.longValue();
        }
    }
}
