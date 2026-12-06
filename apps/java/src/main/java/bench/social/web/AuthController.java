package bench.social.web;

import bench.social.dto.Dto.AuthResult;
import bench.social.dto.Dto.Token;
import bench.social.security.AuthInterceptor;
import bench.social.security.Public;
import bench.social.service.AccountService;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class AuthController {

    private final AccountService accounts;
    private final JsonBody json;

    public AuthController(AccountService accounts, JsonBody json) {
        this.accounts = accounts;
        this.json = json;
    }

    @Public
    @PostMapping("/api/auth/register")
    ResponseEntity<AuthResult> register(HttpServletRequest req) {
        return ResponseEntity.status(201).body(accounts.register(json.read(req)));
    }

    @Public
    @PostMapping("/api/auth/login")
    AuthResult login(HttpServletRequest req) {
        return accounts.login(json.read(req));
    }

    @PostMapping("/api/auth/refresh")
    Token refresh(@RequestAttribute(AuthInterceptor.USER_ID) long me) {
        return new Token(accounts.refresh(me));
    }
}
