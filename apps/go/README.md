# Social API — Go implementation

Go version of the benchmark API in [`SPEC.md`](../../SPEC.md). It has all 58 endpoints.

## Versions and libraries

| Concern | Choice |
|---|---|
| Runtime | Go 1.25 (`golang:1.25-alpine` build stage, `CGO_ENABLED=0`, static binary) |
| Runtime image | `gcr.io/distroless/static-debian12:nonroot` (runs as non-root, no shell) |
| Base images | pinned by digest in the `Dockerfile` (tag kept for humans) |
| HTTP | standard `net/http`, Go 1.22+ method/path patterns on `http.ServeMux` |
| PostgreSQL | `github.com/jackc/pgx/v5` + `pgxpool` |
| Redis | `github.com/redis/go-redis/v9` |
| S3 / MinIO | `github.com/minio/minio-go/v7` (path-style) |
| JWT | `github.com/golang-jwt/jwt/v5`, HS256 only (`WithValidMethods`) |
| Passwords | `golang.org/x/crypto/bcrypt`, cost 10 |
| Images | `image/jpeg`, `image/png`, `golang.org/x/image/draw` (BiLinear) |
| PDF | `github.com/go-pdf/fpdf` (core Helvetica font, no font files) |
| UUID | `github.com/google/uuid` (v4 object keys) |

The exact versions are in `go.mod` / `go.sum`. `golang.org/x/crypto` and `golang.org/x/image`
are pinned to the last releases that build with Go 1.25 (newer releases need Go 1.26).

## Layout

```
cmd/server            main: config, connect with retry, HTTP server, graceful shutdown
internal/config       env vars (fail fast, lists all missing variables)
internal/db           pgxpool setup, SQLSTATE helpers (23505, 23503)
internal/cache        go-redis wrapper, fail-open reads, login counter
internal/flight       per-key single-flight for cache misses (SPEC §6 v1.1), with unit test
internal/storage      minio-go wrapper (put, streamed get, head-bucket)
internal/auth         JWT sign/verify, bearer middleware, bcrypt helpers
internal/httpx        SPEC error body, JSON helpers, path/query parsing, panic recovery
internal/model        JSON response types (timestamps with ms + Z)
internal/imaging      magic bytes, dimension guard, thumbnail, avatar, identicon, activity chart
internal/pdf          account export
internal/handlers     one file per area; all SQL is static text from SPEC §8
```

## Tuning (what and why)

| Item | Value | Why |
|---|---|---|
| `GOMAXPROCS` | automatic | Go 1.25 reads the cgroup CPU quota, so the value is 2 in the container. |
| `GOMEMLIMIT` | `850MiB` (Dockerfile env) | Soft heap limit below the 1 GiB container limit. GC gets more aggressive before the kernel OOM-kills the process. |
| `GOGC` | `200` | Fewer GC cycles at a steady state. `GOMEMLIMIT` caps the cost of this. |
| DB pool | `MaxConns = MinConns = DB_POOL_MAX` (20), lifetime 1 h ± 5 min jitter | The pool is warm at start. pgx default exec mode (automatic prepared-statement cache) is kept. The jitter stops all 20 connections from reconnecting in the same tick. |
| Statement timeout | `statement_timeout=30000` per connection | SPEC §9. Postgres also has the same server default. |
| Redis | pool 64, `DisableIdentity` | No `CLIENT SETINFO` round trip on a new connection. |
| S3 | keep-alive transport (256 idle conns), 30 s timeout per operation, `DisableContentSha256` (UNSIGNED-PAYLOAD) | The SDK does not hash each upload a second time. |
| Image decodes | semaphore of `GOMAXPROCS` (2) | Worst case for one 4096×4096 upload is ~240 MiB (progressive JPEG: DCT coefficients + image) or 128 MiB (16-bit RGBA PNG). The cap keeps the worst case inside 1 GiB. Image work is CPU-bound, so more parallel work does not give more throughput. |
| Resampling | `x/image/draw` BiLinear, `draw.Src` for opaque sources (fast paths), `draw.Over` on white for alpha | SPEC asks for "at least bilinear". |
| PNG encode | `BestSpeed`, pooled encoder buffers | Identicon and activity PNGs are pixel exact for any compression level. |
| HTTP server | `ReadHeaderTimeout 5s`, `ReadTimeout 30s`, `WriteTimeout 60s`, `IdleTimeout 120s`, 64 KiB max header | Slowloris protection. Keep-alive is on. |
| Logging | errors only (stderr), no access log | SPEC §1 fairness rule. |
| JSON | `encoding/json`, explicit `Content-Length` | No chunked encoding for bodies larger than 2 KiB. |

## Notes and SPEC interpretations

- **Cache single-flight (SPEC §6 v1.1).** All six cached endpoints go through one helper
  (`handlers.cached`). On a Redis miss, `internal/flight` (a mutex + map of in-flight calls,
  like `x/sync/singleflight`) lets one request per key recompute; other requests for that key
  wait for its result and do not query the DB. The entry is deleted when the flight ends, so
  nothing is kept and errors are not cached. The computing request writes Redis before the
  flight ends. The computation runs on a detached context (`context.WithoutCancel` + 30 s
  timeout), because waiters share its result; a waiter whose own client goes away stops
  waiting. Requests that waited get `X-Cache: MISS` (they did not read Redis).
  Unit test: `go test -race ./internal/flight`.
- **Routing conflict.** `GET /api/users/by-username/{username}` and `GET /api/users/{id}/<x>` overlap.
  Go's `ServeMux` rejects this as a conflict. So all `GET /api/users/{id}/{sub}` routes go
  through one small dispatcher: `id == "by-username"` goes to the username lookup, other values
  go to a map of sub-routes. `GET /api/users/suggestions` is a literal and wins over `{id}`.
- **Unknown routes and wrong methods** both return `404 not_found` (JSON). The mux has a
  catch-all `/` handler, so Go never sends its own plain-text 405.
- **Auth before validation.** On protected routes the token is checked first. A bad path ID
  with no token gives `401`, not `400`.
- **Passwords longer than 72 bytes.** SPEC allows 72 *characters*. Multi-byte characters can make
  more than 72 bytes, and `x/crypto/bcrypt` refuses such input. bcrypt only uses the first
  72 bytes anyway, so the app truncates to 72 bytes before it hashes or compares.
- **Login (SPEC §4):** a `username` that does not match `^[A-Za-z0-9_]{3,30}$`, or a `password`
  that is not a string of 1..72 code points (missing, `null`, wrong JSON type included), → `401`
  at once, with no Redis or DB call. Bad JSON syntax is still `400`. Then the rate limit runs
  (fails open if Redis is down), then the lookup.
- **Input that PostgreSQL cannot store** (invalid UTF-8 such as `?q=%FF`, NUL) in `search/posts`
  `q` → `400`; in `users/by-username/{username}` → `404` (no such user can exist).
- **`display_name` in register:** absent or `null` → the username. A string that is empty
  after trim → `400`.
- **`PATCH /api/me`:** `null` fields are treated as absent.
- **Query params:** a present but empty `limit` / `before` (`?limit=`) → `400`. `search/posts`
  `q` is not trimmed: 1..100 code points.
- **NUL characters** (`\u0000`) in text inputs → `400`, because PostgreSQL text cannot store them.
- **`media_id` ≤ 0** → `400`, the same as media that is not mine.
- **Avatar/thumbnail with alpha** is composited on white, because JPEG has no alpha.
- **`GET /api/users/{id}/avatar`** reads `avatar_key` from the DB, so a reset DB never serves a
  stale object from S3.
- **`GET /api/me` for a deleted user** (valid token, no row) → `404 not_found`.
- **Comments list** is newest first (`ORDER BY c.id DESC`), the same as the other cursor lists.
- **Likers list** (`GET /api/posts/{id}/likes`) uses the followers query shape on `likes`
  (`ORDER BY l.user_id DESC`, cursor = user id). SPEC §8 has no SQL for it.
- **Writes in transactions:** create/edit post (with hashtags), like + notification,
  follow + notification, and comment + notification each run in one transaction, as in SPEC §8.
  The comment insert returns the author summary in the same statement
  (`WITH c AS (INSERT ... RETURNING ...) SELECT ... JOIN users`), so there is no extra round
  trip while the counter trigger holds the post row lock.
- **PDF:** characters outside printable Latin-1 become `?`. The meta line uses `·` (U+00B7,
  which is in Latin-1).
