# Social API — Rust

Rust implementation of the benchmark API in [`SPEC.md`](../../SPEC.md) (58 endpoints).

| Item | Choice |
|---|---|
| Toolchain | Rust 1.97.1 (`rust:1.97.1-slim-bookworm`, pinned by digest), edition 2024, MSRV 1.88 |
| HTTP | `axum` 0.8.9 router on `hyper` 1.x `http1::Builder` (own accept loop, HTTP/1.1 keep-alive only), `tokio` 1.54 multi-thread runtime |
| Postgres | `tokio-postgres` 0.7.19 + `deadpool-postgres` 0.15 (`prepare_cached` per connection) |
| Redis | `redis` 1.8 `ConnectionManager` (one multiplexed, auto-reconnecting connection) |
| S3 | `rust-s3` 0.39 (path-style, no TLS stack compiled in) |
| JWT | `jsonwebtoken` 12 (`rust_crypto` backend), HS256 only |
| Passwords | `bcrypt` 0.19, cost 10, on the blocking pool |
| Images | `image` 0.25 (JPEG/PNG decode, PNG encode), `fast_image_resize` 6 (SIMD bilinear), `jpeg-encoder` 0.7 |
| PDF | `pdf-writer` 0.15, built-in Helvetica + WinAnsiEncoding |
| Allocator | `mimalloc` |
| Time | `time` 0.3 (already pulled in by rust-s3; replaced chrono, RUSTSEC-2026-0543 unmaintained) |
| Runtime image | `gcr.io/distroless/cc-debian12:nonroot` (pinned by digest): glibc + libgcc only, no shell, uid 65532 |

## Layout

```
src/
  main.rs        runtime setup, startup retries (60 s), hyper accept loop (header/idle timeout),
                 graceful shutdown (SIGTERM/SIGINT, 20 s drain), SQL column macros
  config.rs      env vars only; fails fast listing every missing var
  db.rs          deadpool pool (max = DB_POOL_MAX, statement_timeout 30 s per session)
  cache.rs       Redis GET/SET EX/DEL/INCR+EXPIRE/PING, all fail-open with a 1 s timeout;
                 cache-aside `get_or_compute` with in-process single-flight (SPEC §6 v1.1)
  storage.rs     S3 put/get/bucket create
  auth.rs        JWT issue/verify, AuthUser extractor (stateless), bcrypt helpers
  error.rs       AppError -> {"error":{"code","message"}}; DB/pool/join errors -> logged + generic 500
  extract.rs     JsonBody (64 KiB -> 413, bad JSON -> 400, 30 s read timeout), PathId, PathStr, ListQuery,
                 text validation (trim, code points, NUL -> 400)
  models.rs      response structs + row mappers (column index + try_get, no panics), ms timestamps
  imaging.rs     multipart streaming read (5 MiB cap), magic bytes, header-only dimension check,
                 thumbnail / avatar / identicon / activity chart
  pdf.rs         export PDF (A4, 50 pt margins, word wrap with Helvetica AFM widths, page breaks)
  routes/        one module per SPEC section; `routes/mod.rs` holds the router and the cache-aside helper
```

## Why tokio-postgres + deadpool (not sqlx)

* Every query is a named prepared statement cached per connection (`prepare_cached`), binary
  protocol for params and results, no per-query runtime type checks or macro layer.
* tokio-postgres pipelines concurrent queries on one connection: user stats, the activity chart and
  the PDF export send their two independent read-only queries together (`tokio::try_join!`) on a single
  pooled connection. It is the same SQL and the same connection count; only the round trips overlap.
  Pipelining is never used inside a transaction (all transactional writes run their statements in
  order), so transaction semantics are unchanged.
* Transactions (create/edit post, like, follow, comment + notification) use `client.transaction()`.
  If the client disconnects mid-request, hyper drops the handler future; dropping a
  `tokio_postgres::Transaction` that was not committed queues a `ROLLBACK` on that connection before
  it can be reused, so no half-done transaction leaks back into the pool.
* No pool connection is held across bcrypt, image work or S3 calls (connections are taken after /
  released before those steps).
* Lower per-query overhead than sqlx in published benchmarks (TechEmpower) and fewer dependencies.
* `RecyclingMethod::Fast`: no health-check query when a connection goes back to the pool.

## Tuning

| Knob | Value | Why |
|---|---|---|
| tokio worker threads | `available_parallelism()` (cgroup aware → 2) | one worker per vCPU; override with `WORKER_THREADS` |
| `max_blocking_threads` | `4 × CPUs` (8) | bcrypt / image / PDF work; bounded so a login storm cannot spawn hundreds of threads |
| image semaphore | `CPUs` permits | at most 2 concurrent decodes → bounded memory (a 4096² RGBA decode is 64 MiB). The owned permit moves into the blocking task, so the bound holds even when the client disconnects mid-decode |
| DB pool | `DB_POOL_MAX` (20), wait timeout 30 s | SPEC |
| Redis | 1 multiplexed connection, 1 s op timeout | pipelining beats a pool for small commands |
| TCP | `TCP_NODELAY` on accepted sockets | lower latency for small responses |
| HTTP | hyper `http1::Builder`, keep-alive on, `header_read_timeout` 30 s (also the idle keep-alive timeout; nginx closes idle upstream connections after 5 s, so it never races) | `axum::serve` sets no timer, so it has no slowloris / idle guard |
| Body timeouts | JSON body 30 s, multipart upload 60 s | slow-body guard |
| Release profile | `opt-level=3`, `lto="fat"`, `codegen-units=1`, `panic="unwind"`, `strip` | fast binary; `unwind` so a panic (e.g. in an image decoder on a crafted file) kills one task (500 / closed connection), not the whole process |
| Allocator | mimalloc | faster than glibc malloc for many small allocations across threads |
| JSON | `serde_json::to_vec` of typed structs, hand-written timestamp formatter | no maps, no `flatten` |

CPU work placement:
* `spawn_blocking`: bcrypt hash/verify, image decode + resize + encode, PDF render.
* Inline on the async worker: identicon (~80 µs) and activity chart (~70 µs) PNGs, header-only
  image dimension parsing, JSON serialization. A blocking-pool hop costs more than the work.

Measured on the dev Mac (release, single thread): 800×600 JPEG upload pipeline (decode + bilinear
thumbnail + JPEG q80) ≈ 3.3 ms; avatar ≈ 1.9 ms. `fast_image_resize` made resizing 9× faster than
`image::imageops::resize`; `jpeg-encoder` encodes ≈ 2.5× faster than the `image` JPEG encoder.

## Build / run

```
scripts/dev.sh build rust     # docker build (deps layer cached; sources are re-touched so cargo always rebuilds the crate)
scripts/dev.sh up rust        # http://localhost:8083
scripts/dev.sh test rust      # contract tests -> .logs/test-rust.log
cargo test                    # unit tests (timestamps, hashtags, identicon/activity pixels, thumbnails, PDF, LIKE escape)
```

## Notes and interpretations of the SPEC

* **Readiness S3 check**: `rust-s3` has no HeadBucket call. `/health/ready` uses `Bucket::exists()`
  (ListBuckets + name check), which proves the same thing (reachable, credentials valid, bucket exists).
* **NUL / invalid UTF-8** (SPEC §2): `check_text` (all trimmed text fields), `email`, passwords
  (register / new password), `q` and string path params reject U+0000 with `400`. Invalid UTF-8 in
  JSON (and lone `\ud800` escapes) is rejected by serde_json (`400`); invalid UTF-8 in a string path
  param is rejected by axum's `Path` (`400`); in the query string `form_urlencoded` decodes it leniently
  to U+FFFD (allowed by SPEC). A login with NUL in the password is a normal failed login (`401`).
* **JSON Content-Type** is not required on requests; any body that parses as JSON is accepted.
  Body limit 64 KiB (`DefaultBodyLimit`) → 413; upload routes allow a 6 MiB multipart body and cap the
  `file` part at exactly 5 MiB while streaming (413 as soon as it is exceeded, no unbounded buffering).
* **Unknown method on a known path** returns `404 not_found` (same as unknown routes).
* **Trim** uses Rust `str::trim` (Unicode White_Space). Lengths are counted in code points.
* **display_name on register**: absent or `null` → username; present but blank after trim → 400.
  PATCH `/api/me` with a field `null`/absent → field unchanged.
* **Login input shape** (SPEC §4 update): `username` not a string matching `^[A-Za-z0-9_]{3,30}$`, or
  `password` not a string of 1..72 code points (missing, `null`, wrong JSON type included) → `401` at
  once, with no Redis or DB call. Only a body that is not valid JSON (or not an object) is a `400`.
* **Redis failure** on the login counter → fail open (no rate limit) like the cache.
* **Comments list order** is `id DESC` (newest first), matching the `before` cursor semantics.
* **JPEG output** (thumbnails, avatars) uses 4:2:0 chroma subsampling (jpeg-encoder default);
  quality 80 (thumbnail) / 85 (avatar) as SPEC §7.
* **PDF**: Helvetica AFM widths for ASCII; other Latin-1 characters are measured as 556/1000 em for
  wrapping. Characters outside Latin-1 (and C1 controls) are written as `?`; `·` (U+00B7) is used in
  the meta line. Content streams are not compressed.
* **Identicon / activity** responses are generated per request (no caching beyond the HTTP
  `Cache-Control` header the SPEC asks for).
* User stats query casts the two `COALESCE(sum(...), 0)` columns to `bigint` (same plan; makes the
  Rust type explicit).
* **Single-flight** (SPEC §6 v1.1, all 6 cached endpoints): on a Redis miss the first request
  spawns the recomputation as its own tokio task and registers a `watch` receiver in a
  `Mutex<HashMap<key, Receiver>>`; concurrent misses for the same key clone that receiver and wait
  (they never query the DB). The task writes Redis (success only), removes the map entry, then
  publishes the result. Because it is a spawned task, a dropped owner (client disconnect) cannot
  cancel it or strand waiters; if it panics, a drop guard removes the entry and waiters get `500`.
  Waiters answer `X-Cache: MISS`. Nothing is kept after the flight ends (errors are not reused).
* **Body read timeouts**: a JSON body not received within 30 s (multipart: 60 s) → `400`.
* **Content-Disposition** filename is built from the username filtered to `[A-Za-z0-9_]`.
* **Graceful shutdown**: on SIGTERM the listener closes, idle keep-alive connections close, in-flight
  requests get up to 20 s.

## Review log (independent review, 2026-12-05)

| Severity | Finding | Fix |
|---|---|---|
| High | NUL (U+0000) in text inputs reached PostgreSQL → `500` (search `q`, post/comment/message body, bio, display_name, email) | central check in `check_text` / `ListQuery` / `PathStr`, plus email & password → `400` |
| High | `panic = "abort"`: any panic (e.g. inside a third-party image decoder on a crafted upload) would kill the whole server | `panic = "unwind"`; tokio isolates the panic to one task |
| Medium | `axum::serve` has no header-read / idle timeout (slowloris, idle connection exhaustion on the exposed port) and no body timeouts | own hyper accept loop with `header_read_timeout` 30 s + graceful drain; 30 s / 60 s body timeouts |
| Medium | Image semaphore permit was held by the request future, not the blocking task: a client disconnect released it while decode continued (memory bound not enforced) | `acquire_owned` permit moved into `spawn_blocking` (`routes::image_job`) |
| Low | Base images not pinned (`rust:1-slim-bookworm`, `debian:bookworm-slim`) | pinned tag + digest; runtime switched to distroless `cc` nonroot (smaller, no shell) |
| Low | `chrono` flagged unmaintained by `cargo audit` | replaced with `time` (already in the tree), 8 crates fewer |
| Low | Content-Disposition built from a DB value with `HeaderValue::from_str` (500 on a bad row) | filter to `[A-Za-z0-9_]` |
| Low | `WORKER_THREADS=0` would panic at startup | ignored unless > 0 |
| Info | File modes were 600 | 644 / 755 |
| Medium | (SPEC v1.1) cache stampede: every concurrent miss of a hot key recomputed it | single-flight in `Cache::get_or_compute` |
