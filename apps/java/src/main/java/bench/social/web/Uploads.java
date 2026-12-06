package bench.social.web;

import bench.social.error.ApiException;
import jakarta.servlet.http.HttpServletRequest;
import java.io.IOException;
import java.util.concurrent.Semaphore;
import java.util.function.Function;
import org.springframework.stereotype.Component;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.multipart.MultipartHttpServletRequest;
import org.springframework.web.util.WebUtils;

/**
 * Reads the multipart part {@code file}. Multipart parsing is lazy, so it happens here, after the
 * auth check. Tomcat enforces the 5 MiB file limit while it streams the part (413 via
 * MaxUploadSizeExceededException).
 *
 * <p>Memory bound: at most {@link #MAX_IN_FLIGHT} uploads are parsed and processed at the same
 * time (each holds up to 5 MiB of original bytes plus the derived JPEG). Other upload requests
 * wait (their virtual thread parks; the unread body stays in the socket / nginx buffer). Without
 * this bound a burst of large uploads could fill the heap and stop the JVM.
 */
@Component
public final class Uploads {

    static final int MAX_IN_FLIGHT = 16;

    private final Semaphore inFlight = new Semaphore(MAX_IN_FLIGHT, true);

    /** Reads the {@code file} part and applies {@code handler} to its bytes inside the upload bound. */
    public <T> T withFile(HttpServletRequest req, Function<byte[], T> handler) {
        try {
            inFlight.acquire();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted", e);
        }
        try {
            return handler.apply(file(req));
        } finally {
            inFlight.release();
        }
    }

    private static byte[] file(HttpServletRequest req) {
        MultipartHttpServletRequest mr = WebUtils.getNativeRequest(req, MultipartHttpServletRequest.class);
        if (mr == null) {
            throw ApiException.badRequest("multipart/form-data with a part named file is required");
        }
        MultipartFile f = mr.getFile("file");
        if (f == null) {
            throw ApiException.badRequest("part named file is required");
        }
        try {
            return f.getBytes();
        } catch (IOException e) {
            throw ApiException.badRequest("cannot read file");
        }
    }
}
