package bench.social.security;

import bench.social.config.CpuPool;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import org.springframework.security.crypto.bcrypt.BCrypt;
import org.springframework.stereotype.Component;

/**
 * bcrypt cost 10 (SPEC §2.3). Verifies $2a$ / $2b$ / $2y$ hashes. Runs on the CPU pool, not on
 * the request's virtual thread.
 *
 * <p>Input is the UTF-8 bytes cut to 72 bytes: this is what every bcrypt implementation hashes
 * (the algorithm ignores later bytes), and it avoids the "more than 72 bytes" exception of newer
 * Spring Security versions for 72-character non-ASCII passwords.
 */
@Component
public final class PasswordHasher {

    private static final int COST = 10;

    private final CpuPool cpu;
    private final String dummyHash;

    public PasswordHasher(CpuPool cpu) {
        this.cpu = cpu;
        this.dummyHash = BCrypt.hashpw(bytes("not-a-real-password-0123456789"), BCrypt.gensalt(COST));
    }

    public String hash(String raw) {
        byte[] pw = bytes(raw);
        return cpu.call(() -> BCrypt.hashpw(pw, BCrypt.gensalt(COST)));
    }

    public boolean verify(String raw, String hash) {
        byte[] pw = bytes(raw);
        return cpu.call(() -> {
            try {
                return BCrypt.checkpw(pw, hash);
            } catch (IllegalArgumentException e) {
                return false;
            }
        });
    }

    /** Same cost as a real compare, for unknown users (no timing leak). */
    public void dummyVerify(String raw) {
        verify(raw, dummyHash);
    }

    private static byte[] bytes(String raw) {
        byte[] b = raw.getBytes(StandardCharsets.UTF_8);
        return b.length > 72 ? Arrays.copyOf(b, 72) : b;
    }
}
