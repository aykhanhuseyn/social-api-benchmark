# Social API — Java implementation

Spring Boot WebMVC on embedded Tomcat with virtual threads, plain JDBC (no ORM), Lettuce, MinIO SDK.
Implements all 58 endpoints of `SPEC.md`.

## Versions

| Item | Version |
|---|---|
| Java | 25 (LTS), Eclipse Temurin 25.0.5.1+2 (`maven:3-eclipse-temurin-25` build with Maven 3.10.2, `eclipse-temurin:25-jre` runtime; both pinned by digest in the Dockerfile) |
| Spring Boot | 3.5.16 (WebMVC, embedded Tomcat 10.1, Jackson 2.19) — parent BOM pins all transitive versions |
| DB | PostgreSQL JDBC driver + HikariCP (versions from the Boot BOM), `JdbcTemplate`, `TransactionTemplate` |
| Redis | Lettuce (from the Boot BOM), one shared auto-pipelined connection, byte[] values |
| S3 | MinIO Java SDK 8.5.17 (OkHttp, HTTP/1.1, path-style) |
| bcrypt | `spring-security-crypto` `BCrypt` (cost 10), no Spring Security filter chain |
| Images | `javax.imageio` + `java.awt` (headless) |
| PDF | Apache PDFBox 3.0.8, standard Helvetica |
| JWT | hand-rolled HS256 (`javax.crypto.Mac` + `MessageDigest.isEqual`) |

All versions are pinned in `pom.xml` (Maven has no lock file; pinned versions + the Boot BOM play that role).

## Layout

```
src/main/java/bench/social/
  config/      AppEnv (env parsing, DATABASE_URL -> JDBC URL), InfraConfig (Hikari, Lettuce, MinIO, CPU pool), WebConfig
  security/    JwtService, AuthInterceptor (@Public opt-out), PasswordHasher
  web/         controllers by domain, JsonBody (64 KiB limit, typed fields), Params (ids, limit, before), Text, Uploads
  service/     AccountService, PostService (transactions), MediaService, RedisCache (cache-aside + rate limit)
  repository/  SQL from SPEC §8 (JdbcTemplate, positional parameters), Rows (mapping + binding)
  storage/     ObjectStorage (MinIO, bucket created at startup)
  imaging/     ImageProcessor (sniff, header dims, resample, JPEG), GeneratedImages (identicon, activity chart)
  pdf/         PdfExporter
  error/       ApiException, ApiExceptionHandler, JsonErrorController (/error)
```

## Runtime tuning

- **Virtual threads** (`spring.threads.virtual.enabled=true`): every Tomcat request runs on its own virtual
  thread; blocking JDBC / Lettuce / OkHttp calls park the virtual thread, not a carrier.
  Java 25 has JEP 491, so `synchronized` blocks in libraries no longer pin carriers.
- **CPU pool**: bcrypt, image decode/resize/encode and PDF rendering run on a fixed pool of
  `availableProcessors()` (= 2) platform threads. Virtual threads are not preempted, so a 70 ms bcrypt on a
  virtual thread would hold one of the two carriers and stall every other request. The queue is unbounded (like
  goroutines or the libuv pool): queued tasks only reference data their request already holds, no task submits to
  the pool, and nobody waits on it while holding a DB connection, so overload means latency, not deadlock.
- **Upload bound**: at most 16 uploads are parsed and processed at once (`Uploads`); more wait on a semaphore
  with their body unread. This caps upload memory (16 × 5 MiB + derived images) so a burst cannot fill the heap.
- **Jackson**: shared bounded buffer-recycler pool instead of the default thread-local one (a new virtual thread
  per request never reuses a thread-local buffer).
- **JVM** (Dockerfile `ENTRYPOINT`): G1 GC, heap fixed at 60 % of the 1 GiB limit (`InitialRAMPercentage` =
  `MaxRAMPercentage` = 60, `AlwaysPreTouch`), `MaxMetaspaceSize=160m`, `ReservedCodeCacheSize=96m`,
  `MaxDirectMemorySize=64m`, `-Xss512k`, `ExitOnOutOfMemoryError`, `MALLOC_ARENA_MAX=2`. Full C2 JIT (tiered
  compilation not reduced).
  G1 was chosen over ZGC: better throughput with a small heap on 2 vCPU.
  AppCDS / AOT cache is not used: a training run needs the database at build time. Startup is ~3-5 s.
- **Tomcat**: `max-connections=20000`, `accept-count=2048`, keep-alive 75 s (longer than nginx's 60 s upstream
  keep-alive, so nginx always closes an idle connection first), unlimited requests per keep-alive connection,
  no access log, MBean registry off. Errors that Tomcat answers itself (malformed request line/header, bad URI
  encoding) go through `JsonErrorReportValve` and get the SPEC JSON error body instead of Tomcat's HTML page.
- **Spring MVC**: `FormContentFilter` is off (it would read a whole form-encoded PUT/PATCH/DELETE body into
  memory before auth); the `Accept` header is ignored (the API always answers JSON or the handler's explicit
  image/PDF type).
- **Hikari**: `maximumPoolSize = minimumIdle = DB_POOL_MAX`, 30 s wait for a connection, startup retries for
  60 s (`initializationFailTimeout`). JDBC `reWriteBatchedInserts=true`, `prepareThreshold` default (5),
  `statement_timeout=30s` set per connection.
- **Cache single-flight** (SPEC §6 v1.1): `RedisCache` keeps a `ConcurrentHashMap<String, CompletableFuture<byte[]>>`
  of in-flight recomputations. On a miss, the first request (`putIfAbsent`) runs the query on its own virtual thread;
  concurrent misses `join()` its future (answer `X-Cache: MISS`, or the same error, e.g. 404). The entry is
  removed in `finally` after SETEX, so nothing is kept and errors are not cached.
- **Redis**: Lettuce, one shared connection (thread safe, pipelined), 2 s command timeout, commands rejected
  while disconnected (cache fails open quickly).
- **S3**: OkHttp timeouts connect 5 s, read/write 30 s, call 60 s. Media upload sends original and thumbnail in
  parallel.
- **ImageIO**: `ImageIO.setUseCache(false)` (no temp files).
- Logging: WARN/ERROR only, no access log.

## Notes and choices where SPEC leaves room

- **Wrong HTTP method on a known path** (for example `PUT /api/posts/1`) → `404 not_found`, because SPEC says
  "routes not listed → 404". Spring would answer 405.
- **Auth happens after routing**: an unknown route without a token is `404`, a known protected route without a
  token is `401`. Path / query validation (`400`) happens after auth.
- **Validation order**: body validation (`400`) before existence / ownership checks (`404`/`403`).
- `GET /api/posts/{id}/comments` and `/likes` for a missing post return an empty list (same rule as user lists).
- `PATCH /api/me`: a field that is absent or `null` is not changed.
- Login: a `username` that does not match `^[A-Za-z0-9_]{3,30}$`, or a `password` that is not a string of
  1..72 code points (absent or wrong type included), is `401` at once with no Redis or DB call (SPEC §4). Body
  that is not a JSON object is still `400`.
- JWT signature: the given base64url segment is compared (constant time) with the canonical encoding of the
  expected HMAC, so non-canonical encodings of the same signature are rejected.
- Login rate limit and cache **fail open** when Redis is down (errors are logged).
- `GET /api/me` for a user that no longer exists → `404`.
- Passwords: the 8..72 length rule counts code points (SPEC §2). bcrypt hashes the first 72 UTF-8 bytes (what
  every bcrypt implementation does); this avoids the exception newer Spring Security throws above 72 bytes.
- Trimming uses `String.strip()` (Unicode whitespace).
- Thumbnails / avatars: bilinear resampling in halving steps (better than one big bilinear step), alpha
  composited on white. JPEG quality 0.80 / 0.85 in ImageIO = IJG quality 80 / 85.
- Corrupt images and image types ImageIO cannot decode (for example CMYK JPEG) → `400`.
- `/error` (Spring Boot's error path) answers with the SPEC error body; a direct `GET /error` is `404`.
- PDF: characters outside Latin-1 become `?`, control characters become spaces, `·` is used in the meta line.
  Line height is 1.3 × font size. Saved with a classic xref table (no object streams) so the font dictionary
  `/BaseFont /Helvetica` is plain text like in the other implementations; page content is Flate-compressed.
- SQLState `23505` → 409, `23503` → 404, class `22` (data exception, for example a NUL character in text) → 400,
  anything else → generic 500 (logged, never returned).

## Test status

- `scripts/dev.sh test java`: 511 / 511 contract checks pass.
- Identicon and activity chart verified pixel by pixel against SPEC §7.3 / §7.4.
- Quick `ab -k -c 200` sanity run: 0 failed requests, ~500 MiB container memory.
