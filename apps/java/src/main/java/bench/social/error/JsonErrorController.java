package bench.social.error;

import bench.social.security.Public;
import jakarta.servlet.RequestDispatcher;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.boot.web.servlet.error.ErrorController;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * Replaces Spring Boot's /error page. Used only for errors raised outside Spring MVC (for example
 * by Tomcat itself). Answers with the SPEC error body.
 */
@Public
@RestController
public class JsonErrorController implements ErrorController {

    @RequestMapping("/error")
    ResponseEntity<byte[]> error(HttpServletRequest req) {
        Object sc = req.getAttribute(RequestDispatcher.ERROR_STATUS_CODE);
        // Requested directly (no error attribute): behave like an unknown route.
        int status = sc instanceof Integer i ? i : 404;
        if (status == 405) {
            status = 404;
        }
        if (status < 400) {
            status = 500;
        }
        String code = ErrorBodies.codeFor(status);
        if (code.equals("internal")) {
            status = 500;
        }
        return ErrorBodies.of(status, code, code.replace('_', ' '));
    }
}
