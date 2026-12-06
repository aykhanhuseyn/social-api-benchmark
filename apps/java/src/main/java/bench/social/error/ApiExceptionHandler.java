package bench.social.error;

import jakarta.servlet.http.HttpServletRequest;
import java.io.IOException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.TypeMismatchException;
import org.springframework.dao.DataAccessException;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.HttpMediaTypeException;
import org.springframework.web.HttpRequestMethodNotSupportedException;
import org.springframework.web.bind.ServletRequestBindingException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.context.request.async.AsyncRequestNotUsableException;
import org.springframework.web.multipart.MaxUploadSizeExceededException;
import org.springframework.web.multipart.MultipartException;
import org.springframework.web.servlet.NoHandlerFoundException;
import org.springframework.web.servlet.resource.NoResourceFoundException;

/** Maps every exception to the SPEC §2.1 error body. Never leaks stack traces or SQL errors. */
@RestControllerAdvice
public class ApiExceptionHandler {

    private static final Logger log = LoggerFactory.getLogger(ApiExceptionHandler.class);

    @ExceptionHandler(ApiException.class)
    ResponseEntity<byte[]> api(ApiException e) {
        return ErrorBodies.of(e);
    }

    @ExceptionHandler({NoHandlerFoundException.class, NoResourceFoundException.class,
            HttpRequestMethodNotSupportedException.class})
    ResponseEntity<byte[]> noRoute(Exception e) {
        return ErrorBodies.of(404, "not_found", "route not found");
    }

    @ExceptionHandler(MaxUploadSizeExceededException.class)
    ResponseEntity<byte[]> tooLarge(Exception e) {
        return ErrorBodies.of(413, "payload_too_large", "file too large");
    }

    @ExceptionHandler({MultipartException.class, ServletRequestBindingException.class, TypeMismatchException.class,
            HttpMessageNotReadableException.class, HttpMediaTypeException.class})
    ResponseEntity<byte[]> badRequest(Exception e) {
        return ErrorBodies.of(400, "bad_request", "bad request");
    }

    @ExceptionHandler(DataAccessException.class)
    ResponseEntity<byte[]> dataAccess(DataAccessException e, HttpServletRequest req) {
        String state = ErrorBodies.sqlState(e);
        if ("23505".equals(state)) {
            return ErrorBodies.of(409, "conflict", "already exists");
        }
        if ("23503".equals(state)) {
            return ErrorBodies.of(404, "not_found", "not found");
        }
        if (state != null && state.startsWith("22")) {
            // data exception from user input, for example a NUL character in a text field
            return ErrorBodies.of(400, "bad_request", "invalid value");
        }
        log.error("database error on {} {}", req.getMethod(), req.getRequestURI(), e);
        return ErrorBodies.of(500, "internal", "internal error");
    }

    @ExceptionHandler(AsyncRequestNotUsableException.class)
    ResponseEntity<byte[]> clientGone(Exception e) {
        return null; // client disconnected; nothing to write
    }

    @ExceptionHandler(Exception.class)
    ResponseEntity<byte[]> internal(Exception e, HttpServletRequest req) {
        if (e instanceof IOException && e.getClass().getSimpleName().equals("ClientAbortException")) {
            return null;
        }
        log.error("unhandled error on {} {}", req.getMethod(), req.getRequestURI(), e);
        return ErrorBodies.of(500, "internal", "internal error");
    }
}
