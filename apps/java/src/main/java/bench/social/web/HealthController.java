package bench.social.web;

import bench.social.dto.Dto.Status;
import bench.social.security.Public;
import bench.social.service.RedisCache;
import bench.social.storage.ObjectStorage;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@Public
@RestController
public class HealthController {

    private static final Status OK = new Status("ok");
    private static final Status UNAVAILABLE = new Status("unavailable");

    private final JdbcTemplate jdbc;
    private final RedisCache redis;
    private final ObjectStorage storage;

    public HealthController(JdbcTemplate jdbc, RedisCache redis, ObjectStorage storage) {
        this.jdbc = jdbc;
        this.redis = redis;
        this.storage = storage;
    }

    /** No I/O. */
    @GetMapping("/health")
    Status health() {
        return OK;
    }

    @GetMapping("/health/ready")
    ResponseEntity<Status> ready() {
        boolean ok;
        try {
            Integer one = jdbc.queryForObject("SELECT 1", Integer.class);
            ok = one != null && one == 1 && redis.ping() && storage.ready();
        } catch (RuntimeException e) {
            ok = false;
        }
        return ok ? ResponseEntity.ok(OK) : ResponseEntity.status(503).body(UNAVAILABLE);
    }
}
