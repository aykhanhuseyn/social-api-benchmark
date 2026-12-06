package bench.social.service;

import bench.social.dto.Dto.AuthResult;
import bench.social.dto.Dto.Me;
import bench.social.error.ApiException;
import bench.social.error.ErrorBodies;
import bench.social.repository.UserRepository;
import bench.social.repository.UserRepository.LoginRow;
import bench.social.security.JwtService;
import bench.social.security.PasswordHasher;
import bench.social.web.JsonBody.Obj;
import bench.social.web.Text;
import java.util.Locale;
import java.util.Optional;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.stereotype.Service;

/** Register, login, profile and password (SPEC §4 Auth / Me). */
@Service
public class AccountService {

    private final UserRepository users;
    private final PasswordHasher hasher;
    private final JwtService jwt;
    private final RedisCache cache;

    public AccountService(UserRepository users, PasswordHasher hasher, JwtService jwt, RedisCache cache) {
        this.users = users;
        this.hasher = hasher;
        this.jwt = jwt;
        this.cache = cache;
    }

    public static String userCacheKey(long id) {
        return "cache:user:" + id;
    }

    public AuthResult register(Obj body) {
        String username = body.string("username");
        if (!Text.USERNAME.matcher(username).matches()) {
            throw ApiException.badRequest("username must match ^[A-Za-z0-9_]{3,30}$");
        }
        String email = body.string("email");
        if (Text.length(email) > 254 || !Text.EMAIL.matcher(email).matches()) {
            throw ApiException.badRequest("invalid email");
        }
        email = email.toLowerCase(Locale.ROOT);
        String password = Text.sized(body.string("password"), 8, 72, "password");
        String displayName = body.optString("display_name");
        displayName = displayName == null ? username : Text.trimmed(displayName, 1, 50, "display_name");

        String hash = hasher.hash(password);
        Me me;
        try {
            me = users.insert(username, email, hash, displayName);
        } catch (DataIntegrityViolationException e) {
            if ("23505".equals(ErrorBodies.sqlState(e))) {
                throw ApiException.conflict("username or email already taken");
            }
            throw e;
        }
        return new AuthResult(jwt.issue(me.id()), me);
    }

    public AuthResult login(Obj body) {
        // SPEC §4: a username or password that can never be valid is 401 at once, with no Redis or
        // DB call (keeps rate-limit keys small and bounded).
        String username = body.rawString("username");
        String password = body.rawString("password");
        if (username == null || !Text.USERNAME.matcher(username).matches()
                || password == null || password.isEmpty() || Text.length(password) > 72) {
            throw ApiException.unauthorized("invalid username or password");
        }
        // Rate limit first (SPEC §4).
        if (!cache.allowLogin(username.toLowerCase(Locale.ROOT))) {
            throw ApiException.rateLimited("too many login attempts");
        }
        Optional<LoginRow> row = users.findForLogin(username);
        if (row.isEmpty()) {
            hasher.dummyVerify(password);
            throw ApiException.unauthorized("invalid username or password");
        }
        if (!hasher.verify(password, row.get().passwordHash())) {
            throw ApiException.unauthorized("invalid username or password");
        }
        Me me = row.get().me();
        return new AuthResult(jwt.issue(me.id()), me);
    }

    public String refresh(long me) {
        return jwt.issue(me);
    }

    public Me me(long me) {
        return users.findMe(me).orElseThrow(() -> ApiException.notFound("user not found"));
    }

    public Me updateProfile(long me, Obj body) {
        String displayName = body.optString("display_name");
        String bio = body.optString("bio");
        if (displayName != null) {
            displayName = Text.trimmed(displayName, 1, 50, "display_name");
        }
        if (bio != null) {
            bio = Text.trimmed(bio, 0, 280, "bio");
        }
        Me updated = users.updateProfile(me, displayName, bio)
                .orElseThrow(() -> ApiException.notFound("user not found"));
        cache.invalidate(userCacheKey(me));
        return updated;
    }

    public void changePassword(long me, Obj body) {
        String current = body.string("current_password");
        String next = Text.sized(body.string("new_password"), 8, 72, "new_password");
        String hash = users.passwordHash(me).orElseThrow(() -> ApiException.notFound("user not found"));
        if (!hasher.verify(current, hash)) {
            throw ApiException.forbidden("current password is wrong");
        }
        users.updatePassword(me, hasher.hash(next));
    }
}
