# social-bun

Bun implementation of the Social API benchmark (see `../../SPEC.md`).

## Versions

| Item | Version |
|---|---|
| Runtime | Bun 1.4.5 (SPEC §10: Bun 1.4), pinned (`oven/bun:1.4.5` build stage, `oven/bun:1.4.5-slim` runtime; same version made `bun.lock`) |
| Language | TypeScript (strict, `noUncheckedIndexedAccess`), run directly by Bun (no build step) |
| HTTP | `Bun.serve` with `routes` (static routes win over `:param` routes) |
| Postgres | built-in `Bun.sql` (`new SQL({ url, max })`), tagged templates, named prepared statements |
| Redis | built-in `RedisClient` (RESP3, auto-pipelining) |
| S3 | built-in `S3Client` (path-style). Bucket create/head: small SigV4 signer in `src/storage.ts` (Bun's client has no create-bucket) |
| Images | `sharp` 0.35.6 (libvips, prebuilt linux binaries installed in the Linux build stage) |
| PDF | `pdfkit` 0.21.0, built-in Helvetica |
| JWT | own HS256 with `node:crypto` `createHmac` + `timingSafeEqual` on the base64url signature text (`src/auth.ts`) |
| bcrypt | `Bun.password.hash/verify` (async, runs on Bun's thread pool), cost 10 |

Dependencies are pinned in `package.json`; `bun.lock` is committed; the image runs `bun install --frozen-lockfile --production`.

## Layout

```
src/index.ts         primary: spawns N workers, forwards SIGTERM, replaces a crashed worker
                     (a worker that dies during startup stops the container)
src/server.ts        worker: startup retries, Bun.serve route table, graceful shutdown
src/config.ts        env vars (fail fast)
src/db.ts            Bun.sql pool, Postgres error helpers
src/cache.ts         Redis cache-aside (exact JSON body, X-Cache), login rate limit, fail open
src/storage.ts       S3 put/get with timeouts, SigV4 head/create bucket
src/auth.ts          JWT issue/verify, bcrypt helpers
src/http.ts          HttpError, JSON responses, body/ID/page validation
src/handler.ts       pub()/authed() wrappers: auth + error mapping (no leaks)
src/models.ts        row -> JSON mappers (SPEC §3)
src/postQueries.ts   post projection queries (SPEC §8), one static template per query
src/imaging.ts       upload validation, thumbnail, avatar, identicon, activity chart
src/pdf.ts           PDF layout + worker-thread offload; src/pdfWorker.ts is the thread
src/routes/*.ts      endpoint handlers by area
```

Tests: the shared contract suite (`scripts/dev.sh test bun`). Type check: `bun run typecheck`.

## Tuning

- **Processes.** Bun runs JS on one thread. `src/index.ts` starts `N` worker processes
  (`Bun.spawn`); each calls `Bun.serve({ reusePort: true })` on port 8080, and the kernel
  (SO_REUSEPORT) spreads connections. `N` = `$WORKERS` if set, else the cgroup CPU quota from
  `/sys/fs/cgroup/cpu.max` (2 in the benchmark container, because `navigator.hardwareConcurrency`
  shows the host's CPUs), else `navigator.hardwareConcurrency`.
- **DB pool.** Each worker gets `floor(DB_POOL_MAX / N)` connections (10 + 10 = 20), so the
  container total never exceeds `DB_POOL_MAX`. Connections open lazily on first use.
- **Prepared statements** on (Bun default). Every query is a fixed tagged template, so each is
  prepared once per connection. `statement_timeout = 30 s` is set as a connection parameter.
- **Redis**: one client per worker, auto-pipelining, offline queue off (commands fail fast and
  the app serves from the DB = fail open), unlimited reconnects. Cache `SET` is fire-and-forget.
- **sharp**: `sharp.concurrency(1)` (one libvips thread per operation; parallelism comes from
  concurrent requests on the libuv pool) and `sharp.cache(false)` (bounded memory).
- **PDF**: pdfkit layout is synchronous (~10-40 ms for 100 posts), so it runs on one worker
  thread per process (`new Worker`), not on the event loop. A job that takes more than 30 s, or a
  thread crash, fails the queued jobs (500) and the thread is replaced.
- **bcrypt** runs on Bun's thread pool (`Bun.password` async API).
- **Admission control** (`src/limiter.ts`, per worker): identicon + activity chart (8 active,
  256 queued, 2 s max wait), uploads (8 / 64 / 5 s, body read only after admission), PDF export
  (2 / 64 / 3 s). A full queue or a timed-out wait answers `503 {"error":{"code":"unavailable"}}`
  at once; a request whose client has gone (`req.signal`) leaves the queue without doing work.
  Reason (measured): without it, overload queued thousands of renders that each held pixel
  buffers; RSS reached the 1 GiB container limit in ~4 s and the kernel thrashed on page
  reclaim (no OOM kill), so even `/health` stopped answering. With it, RSS stays ~165 MiB per
  worker under 4000 req/s and latency is normal 2 s after the load stops.
- Body limits are enforced in the app (`readBodyLimited` in `src/http.ts`): JSON 64 KiB, uploads
  5 MiB + 64 KiB multipart overhead. Content-Length is checked before reading; a chunked body is
  read as a stream and reading stops at the limit, so at most the limit is buffered. All of these
  return the SPEC JSON `413`. `maxRequestBodySize` is 1 GiB and is only a backstop (Bun answers it
  with a plain 413); bodies that a handler does not read are not buffered (backpressure).
- No access logs; errors go to stderr only.
- Graceful shutdown: primary forwards SIGTERM; each worker runs `server.stop()` (waits for
  in-flight requests), closes the SQL pool and Redis, then exits. Workers wait at most 5 s for in-flight requests, then close idle keep-alive sockets; the primary force-kills after 8 s (Docker sends SIGKILL at 10 s).

## Notes and choices where the SPEC is open

- `PATCH /api/me`: `null` or absent fields are left unchanged; an empty body returns `Me` unchanged.
- `display_name` given but empty after trim at register → `400` (absent/null → username).
- Login: `username` not matching `^[A-Za-z0-9_]{3,30}$`, or `password` not a string of 1..72 code points
  (including non-string values) → `401` at once, with no Redis or DB call (SPEC §4); then the rate limit.
- Text inputs that contain U+0000 → `400` (PostgreSQL text cannot store it; would otherwise be a 500).
- `GET /api/users/by-username/{username}`: any value that cannot be a username (empty, > 30 chars) → `404`.
- `GET /api/search/posts`: `q` is not trimmed; 1..100 code points.
- Path IDs and `before` accept the full positive int64 range (values above 2^53 are passed to
  Postgres as `BigInt`). JWT `sub` above 2^53-1 is rejected with `401` (this service cannot issue it).
- A token whose user no longer exists: `GET/PATCH /api/me` → `404`.
- `GET /api/posts/{id}/likes` is not in §8; it uses
  `likes l JOIN users u ... WHERE l.post_id = $1 AND (l.user_id < $before) ORDER BY l.user_id DESC` (index `likes_post`).
- `GET /api/posts/{id}/comments` uses `comments_post (post_id, id DESC)`.
- Create comment: the INSERT and the author lookup are one statement (`WITH c AS (INSERT ...) SELECT ... JOIN users`).
- Create/edit post: the post is read back with the projection query after `COMMIT`.
- Export PDF: posts query is `SELECT body, created_at, like_count, comment_count FROM posts WHERE user_id = $me ORDER BY id DESC LIMIT 100`.
  Meta line uses `·` (U+00B7, in Latin-1).
- Uploads: non-multipart request → `400`; Content-Length above 5 MiB + 64 KiB → `413` before
  reading; parts larger than 5,242,880 bytes → `413`; type by magic bytes → `415`; header
  dimensions read with `sharp().metadata()` before decode; format mismatch or decode errors → `400`.
  EXIF orientation is not applied (width/height are the stored pixel dimensions).
- Avatar: exact center square crop (`extract`) then resize to 128×128 (lanczos3), alpha flattened on white.
- bcrypt: Bun pre-hashes passwords longer than 72 *bytes* with SHA-512 (other bcrypt libraries
  truncate). Passwords are limited to 72 code points, so only multi-byte passwords near the limit are affected.
- If S3 succeeds and the media INSERT then fails, the uploaded objects stay (orphans).
