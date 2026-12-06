package bench.social.security;

import bench.social.error.ApiException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.lang.reflect.Method;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.stereotype.Component;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.servlet.HandlerInterceptor;

/**
 * Verifies the bearer JWT on every request to a non-{@link Public} handler and stores the user id
 * in the request attribute {@link #USER_ID}. Runs after routing, so unknown routes answer 404.
 */
@Component
public final class AuthInterceptor implements HandlerInterceptor {

    public static final String USER_ID = "social.userId";

    private final JwtService jwt;
    /** {@link Public} lookup per handler method (fixed set of ~60 methods; annotation scan once, not per request). */
    private final ConcurrentHashMap<Method, Boolean> publicHandlers = new ConcurrentHashMap<>();

    public AuthInterceptor(JwtService jwt) {
        this.jwt = jwt;
    }

    @Override
    public boolean preHandle(HttpServletRequest req, HttpServletResponse res, Object handler) {
        if (!(handler instanceof HandlerMethod hm)) {
            return true;
        }
        boolean isPublic = publicHandlers.computeIfAbsent(hm.getMethod(),
                m -> hm.hasMethodAnnotation(Public.class) || hm.getBeanType().isAnnotationPresent(Public.class));
        if (isPublic) {
            return true;
        }
        String h = req.getHeader("Authorization");
        if (h == null || h.length() < 8 || !h.regionMatches(true, 0, "Bearer ", 0, 7)) {
            throw ApiException.unauthorized("missing bearer token");
        }
        long uid = jwt.verify(h.substring(7).trim());
        if (uid <= 0) {
            throw ApiException.unauthorized("invalid token");
        }
        req.setAttribute(USER_ID, uid);
        return true;
    }
}
