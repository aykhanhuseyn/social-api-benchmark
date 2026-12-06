# Social API — Benchmark Specification (v1)

Five implementations (Bun, Go, Rust, Java, C#) of the **same** social media API.
They share one PostgreSQL schema, one Redis, one MinIO, one Nginx, and the **same resource limits**.
The goal is a fair comparison: same contract, same SQL, same cache rules, same limits.

> If something is not clear in this file, choose the simplest correct behavior and write it in the app README.
> Do not change `infra/db/*.sql`. Do not add tables, columns, indexes or triggers.

---

## 1. Runtime contract

| Item | Value |
|---|---|
| Listen | `0.0.0.0:$PORT` (default `8080`), HTTP/1.1 with keep-alive |
| Database | PostgreSQL 17, `$DATABASE_URL` (e.g. `postgres://social:social@postgres:5432/social_go`) |
| DB pool | at most `$DB_POOL_MAX` connections (default **20**). Same for all apps. |
| Cache | Redis 7, `$REDIS_URL` (e.g. `redis://redis:6379/1`) |
| Object storage | MinIO (S3 API, path-style). `$S3_ENDPOINT`, `$S3_ACCESS_KEY`, `$S3_SECRET_KEY`, `$S3_BUCKET`, `$S3_REGION` |
| Auth secret | `$JWT_SECRET` (HS256) |
| Container | 2 vCPU, 1 GiB RAM, no swap (set in `infra/docker-compose.yml`) |

Startup:
1. Read config only from the env vars above. Fail fast with a clear message if one is missing (except `PORT`, `DB_POOL_MAX`, `S3_REGION` which have defaults).
2. Retry DB / Redis / S3 connections for up to 60 s.
3. Create the bucket `$S3_BUCKET` if it does not exist.
4. Be healthy (`GET /health` = 200) within 60 s.

Rules for fairness:
- **No per-request access logging.** Log only errors (stderr). Nginx also does not log.
- **No response caching** except the Redis cache rules in §6. No in-process caches of query results.
- JWT signature is verified on **every** request (no token cache).
- Use the **reference SQL** in §8 (or SQL with the same plan). No N+1 queries. No ORM-generated queries.
- Runtime tuning inside the app is allowed and encouraged (GC, thread pools, number of worker processes, JIT flags, allocator). Write what you chose in the app README.
- Multiple processes are allowed (e.g. Bun with `reusePort`), but the total must stay inside the container limits.
- Graceful shutdown on SIGTERM.

---

## 2. Conventions

- All API paths start with `/api`, except `/health*`.
- Request and response bodies are JSON (`Content-Type: application/json`), UTF-8. Unknown JSON fields are ignored.
- Max JSON body: **64 KiB** → else `413`.
- IDs are JSON numbers (int64). Path IDs must be positive integers → else `400`.
- Timestamps: UTC, ISO-8601 with **milliseconds** and `Z`: `2026-12-05T14:01:05.590Z` (truncate microseconds).
- Strings: lengths are counted in Unicode code points. Text inputs (`body`, `display_name`, `bio`) are **trimmed** before validation and stored trimmed.
- Any text input (JSON field, query param, path param) containing NUL (U+0000) or invalid UTF-8 → `400` (PostgreSQL rejects NUL; never let it become a 500). Lenient decoding of `%FF` to U+FFFD by the framework is acceptable.
- Booleans are JSON `true/false`. Absent optional values are JSON `null` (not omitted).

### 2.1 Errors

All errors have this body:

```json
{ "error": { "code": "not_found", "message": "post not found" } }
```

| Status | code | When |
|---|---|---|
| 400 | `bad_request` | validation failed, bad JSON, bad path/query param |
| 401 | `unauthorized` | missing / bad / expired token, bad login |
| 403 | `forbidden` | not the owner, wrong current password |
| 404 | `not_found` | resource or route not found |
| 409 | `conflict` | duplicate username or email |
| 413 | `payload_too_large` | body too large |
| 415 | `unsupported_media_type` | upload is not JPEG or PNG |
| 429 | `rate_limited` | login rate limit |
| 500 | `internal` | anything else (never leak stack traces or SQL errors) |
| 503 | `unavailable` | overloaded: admission control rejected the request (bounded queue full / wait timed out); retry later |

`message` is a short human text (free form). Tests check only `status` and `error.code`.

### 2.2 Pagination (cursor)

List endpoints marked **[paged]** accept `?limit=` (int 1..100, default 20) and `?before=` (positive int64, optional).
Response:

```json
{ "items": [ ... ], "next_cursor": 12345 }
```

`next_cursor` = cursor value of the last item if `items.length == limit`, else `null`.
The cursor field is given per endpoint (usually the item `id`). Invalid `limit`/`before` → `400`.

### 2.3 Auth

- Header `Authorization: Bearer <jwt>`. All `/api/*` endpoints need auth **except** the ones marked **[public]**.
- JWT: HS256 only. Header `{"alg":"HS256","typ":"JWT"}`. Payload `{"sub":"<user id as string>","iat":<unix s>,"exp":<iat+86400>}`.
- Verify: alg must be `HS256` (reject `none` and all others), signature (constant time), `exp > now` (≤ 30 s leeway), `sub` is a positive int64.
- Do **not** query the DB to authenticate a request (stateless).
- Passwords: **bcrypt, cost 10**. Verify both `$2a$` and `$2b$` hashes. Seeded users have password `password123`.
- Run bcrypt off the event loop / request thread where the runtime needs it (Bun async API, Rust `spawn_blocking`, etc.).

---

## 3. JSON objects

**UserSummary**
```json
{ "id": 1, "username": "user1", "display_name": "User 1", "avatar_url": null }
```
`avatar_url` = `"/api/users/{id}/avatar"` if `users.avatar_key` is not null, else `null`.

**UserPublic** = UserSummary + 
```json
{ "bio": "", "follower_count": 10, "following_count": 20, "post_count": 5, "created_at": "..." }
```

**Me** = UserPublic + `{ "email": "user1@example.com" }`

**MediaSummary**
```json
{ "id": 7, "url": "/api/media/7/raw", "thumb_url": "/api/media/7/thumb", "width": 1024, "height": 768 }
```

**Media** = MediaSummary + `{ "content_type": "image/jpeg", "size": 123456, "created_at": "..." }`

**Post**
```json
{
  "id": 10, "body": "hello #tag1", "created_at": "...", "updated_at": null,
  "author": { UserSummary },
  "media": null | { MediaSummary },
  "like_count": 3, "comment_count": 1,
  "liked_by_me": false, "bookmarked_by_me": false
}
```

**PublicPost** = Post **without** `liked_by_me` and `bookmarked_by_me` (used only by cached endpoints).

**Comment**
```json
{ "id": 5, "post_id": 10, "author": { UserSummary }, "body": "Nice!", "created_at": "..." }
```

**Notification**
```json
{ "id": 9, "type": "like", "actor": { UserSummary }, "post_id": 10, "created_at": "...", "read": false }
```
`type` ∈ `follow | like | comment`. `post_id` is `null` for `follow`.

**Message**
```json
{ "id": 3, "sender_id": 1, "recipient_id": 2, "body": "Hey!", "created_at": "...", "read_at": null }
```

---

## 4. Endpoints (58)

`[public]` = no auth. `[paged]` = cursor pagination (§2.2). `[cached]` = Redis rule in §6.

### System
| # | Method | Path | Result |
|---|---|---|---|
| 1 | GET | `/health` [public] | `200 {"status":"ok"}` — no I/O |
| 2 | GET | `/health/ready` [public] | DB `SELECT 1`, Redis `PING`, S3 head-bucket. `200 {"status":"ok"}` or `503 {"status":"unavailable"}` |

### Auth
| # | Method | Path | Body | Result |
|---|---|---|---|---|
| 3 | POST | `/api/auth/register` [public] | `{username, email, password, display_name?}` | `201 {token, user: Me}` |
| 4 | POST | `/api/auth/login` [public] | `{username, password}` | `200 {token, user: Me}` |
| 5 | POST | `/api/auth/refresh` | — | `200 {token}` (new token, same `sub`) |

Register validation: `username` `^[A-Za-z0-9_]{3,30}$`; `email` ≤ 254 and `^[^@\s]+@[^@\s]+\.[^@\s]+$` (stored lower-case); `password` 8..72 chars; `display_name` 1..50 after trim (default = username). Duplicate username/email (case-insensitive) → `409` (catch unique violation `23505`, do not pre-check).

Login: if `username` does not match `^[A-Za-z0-9_]{3,30}$` (or `password` is not a string of 1..72 chars) → `401` at once, with no Redis or DB call (this keeps rate-limit keys small). Then look up `lower(username)`. **Rate limit first**: `INCR rl:login:{lower(username)}`; if result is 1 → `EXPIRE 60`; if result > 10 → `429`. Unknown user → still run one bcrypt compare against a fixed dummy hash (no timing leak), then `401`. Wrong password → `401`.

### Me
| # | Method | Path | Result |
|---|---|---|---|
| 6 | GET | `/api/me` | `Me` |
| 7 | PATCH | `/api/me` body `{display_name?, bio?}` | `Me`. display_name 1..50, bio 0..280. Invalidate `cache:user:{id}` |
| 8 | PUT | `/api/me/password` body `{current_password, new_password}` | `204`. Wrong current → `403`. new 8..72 |
| 9 | POST | `/api/me/avatar` multipart `file` | `200 Me`. See §7.2. Invalidate `cache:user:{id}` |
| 10 | GET | `/api/me/bookmarks` [paged] | `Post[]`, cursor = post id |
| 11 | GET | `/api/me/likes` [paged] | `Post[]`, cursor = post id |
| 12 | GET | `/api/me/export.pdf` | PDF, see §7.5 |

### Users
| # | Method | Path | Result |
|---|---|---|---|
| 13 | GET | `/api/users/{id}` [cached] | `UserPublic` or `404` |
| 14 | GET | `/api/users/by-username/{username}` | `UserPublic` or `404` (case-insensitive) |
| 15 | GET | `/api/users/{id}/posts` [paged] | `Post[]`, cursor = post id |
| 16 | GET | `/api/users/{id}/followers` [paged] | `UserSummary[]`, cursor = user id |
| 17 | GET | `/api/users/{id}/following` [paged] | `UserSummary[]`, cursor = user id |
| 18 | POST | `/api/users/{id}/follow` | `204`. Idempotent. Self → `400`. Missing user → `404` (FK `23503`). New follow → notification `follow` to that user |
| 19 | DELETE | `/api/users/{id}/follow` | `204` (idempotent, no existence check) |
| 20 | GET | `/api/users/{id}/relationship` | `{"following": bool, "followed_by": bool}` |
| 21 | GET | `/api/users/{id}/mutuals` | `{"items": UserSummary[]}` — users I follow who also follow `{id}`, max 20 |
| 22 | GET | `/api/users/suggestions` | `{"items": [{"user": UserSummary, "mutual_count": n}]}` max 10 |
| 23 | GET | `/api/users/{id}/stats` [cached] | `{user_id, posts, followers, following, likes_received, comments_received, top_hashtags:[{tag,count}]}` or `404` |
| 24 | GET | `/api/users/{id}/avatar` [public] | image bytes (`image/jpeg`) or `404` |
| 25 | GET | `/api/users/{id}/identicon.png` [public] | PNG, §7.3, or `404` |
| 26 | GET | `/api/users/{id}/activity.png` | PNG, §7.4, or `404` |

List endpoints under `/api/users/{id}/...` do **not** check that the user exists (they return an empty list).

### Posts
| # | Method | Path | Result |
|---|---|---|---|
| 27 | POST | `/api/posts` body `{body, media_id?}` | `201 Post`. body 1..500. `media_id` must belong to me → else `400`. Hashtags §5 |
| 28 | GET | `/api/posts/{id}` | `Post` or `404` |
| 29 | PATCH | `/api/posts/{id}` body `{body}` | `Post`. Owner only (`403`), `404`. Sets `updated_at`, re-parses hashtags |
| 30 | DELETE | `/api/posts/{id}` | `204`. Owner only (`403`), `404` |
| 31 | POST | `/api/posts/{id}/like` | `204`. Idempotent. `404` (FK). New like and author ≠ me → notification `like` |
| 32 | DELETE | `/api/posts/{id}/like` | `204` (idempotent) |
| 33 | GET | `/api/posts/{id}/likes` [paged] | `UserSummary[]` (likers), cursor = user id |
| 34 | GET | `/api/posts/{id}/comments` [paged] | `Comment[]`, cursor = comment id |
| 35 | POST | `/api/posts/{id}/comments` body `{body}` | `201 Comment`. body 1..300. `404` (FK). Author ≠ me → notification `comment` |
| 36 | DELETE | `/api/comments/{id}` | `204`. Comment author **or** post author, else `403`. `404` |
| 37 | POST | `/api/posts/{id}/bookmark` | `204`. Idempotent. `404` (FK) |
| 38 | DELETE | `/api/posts/{id}/bookmark` | `204` (idempotent) |

### Feeds & trending
| # | Method | Path | Result |
|---|---|---|---|
| 39 | GET | `/api/feed` [paged] | Home timeline: my posts + posts of users I follow. `Post[]`, cursor = post id |
| 40 | GET | `/api/feed/global` [paged] | All posts, newest first. `Post[]`, cursor = post id |
| 41 | GET | `/api/trending/posts` [cached] | `{"items": PublicPost[]}` top 20 by like_count in last 7 days |

### Search & hashtags
| # | Method | Path | Result |
|---|---|---|---|
| 42 | GET | `/api/search/posts?q=` [paged] | Full-text (`plainto_tsquery('english', q)`). q 1..100 chars. `Post[]`, cursor = post id |
| 43 | GET | `/api/search/users?q=` | `{"items": UserSummary[]}` username prefix, q `^[A-Za-z0-9_]{1,30}$`, max 20 |
| 44 | GET | `/api/hashtags/{tag}/posts` [paged] | tag `^[A-Za-z0-9_]{1,50}$` (lower-cased). `Post[]`, cursor = post id |
| 45 | GET | `/api/trending/hashtags` [cached] | `{"items": [{"tag": "tag1", "post_count": 99}]}` top 10, last 7 days |

### Notifications
| # | Method | Path | Result |
|---|---|---|---|
| 46 | GET | `/api/notifications` [paged] | `Notification[]`, cursor = id |
| 47 | GET | `/api/notifications/unread-count` | `{"count": n}` |
| 48 | POST | `/api/notifications/read-all` | `204` |

### Messages
| # | Method | Path | Result |
|---|---|---|---|
| 49 | GET | `/api/conversations` | `{"items": [{"user": UserSummary, "last_message": Message, "unread_count": n}]}` max 50, newest conversation first |
| 50 | GET | `/api/conversations/{userId}/messages` [paged] | `Message[]` between me and `userId`, cursor = id |
| 51 | POST | `/api/conversations/{userId}/messages` body `{body}` | `201 Message`. body 1..1000. Self → `400`. `404` (FK) |
| 52 | POST | `/api/conversations/{userId}/read` | `204` — marks messages from `userId` to me as read |

### Media
| # | Method | Path | Result |
|---|---|---|---|
| 53 | POST | `/api/media` multipart `file` | `201 Media`, §7.1 |
| 54 | GET | `/api/media/{id}` | `Media` or `404` |
| 55 | GET | `/api/media/{id}/raw` [public] | original bytes, stored content type, or `404` |
| 56 | GET | `/api/media/{id}/thumb` [public] | thumbnail JPEG or `404` |

### Stats
| # | Method | Path | Result |
|---|---|---|---|
| 57 | GET | `/api/stats` [cached] | `{"users": n, "posts": n, "comments": n, "likes": n, "follows": n, "generated_at": "..."}` |
| 58 | GET | `/api/leaderboard` [cached] | `{"items": UserPublic[]}` top 20 by follower_count desc, id asc |

Routes not listed → `404 not_found`. Note `/api/users/suggestions` and `/api/users/by-username/...` must win over `/api/users/{id}`.

---

## 5. Hashtags

- Regex: `#([A-Za-z0-9_]{1,50})`, applied to the (trimmed) body. Lower-case, unique, **sorted ascending**, max 10 (first 10 after sort).
- Insert in the same transaction as the post (see §8 "create post"). Sorting avoids deadlocks between concurrent upserts.

---

## 6. Redis cache rules

Cache-aside. The cached value is the **exact JSON response body**. On HIT return it unchanged.
Every cacheable endpoint sets header `X-Cache: HIT` or `X-Cache: MISS`.
If Redis fails, serve from the DB (fail open) with `X-Cache: MISS`. Do not cache error responses.

| Endpoint | Key | TTL |
|---|---|---|
| `GET /api/users/{id}` | `cache:user:{id}` | 60 s |
| `GET /api/users/{id}/stats` | `cache:user_stats:{id}` | 60 s |
| `GET /api/trending/posts` | `cache:trending:posts` | 30 s |
| `GET /api/trending/hashtags` | `cache:trending:hashtags` | 60 s |
| `GET /api/stats` | `cache:stats` | 30 s |
| `GET /api/leaderboard` | `cache:leaderboard` | 60 s |

**Single-flight (v1.1, mandatory):** on a cache miss, at most **one** request per process recomputes a given key at a time. Other requests for the same key that miss while it is being computed wait for that result (they do not run the query). Implement it in-process (e.g. a map of in-flight futures/promises keyed by cache key, removed when done; or a per-key async lock + re-check Redis after acquiring it). Errors are not shared after the flight ends. This prevents a cache stampede when a hot key (e.g. `cache:trending:posts`) expires under load. It is coordination, not an extra cache: nothing is kept after the flight ends.

Invalidation: `DEL cache:user:{id}` after `PATCH /api/me` and `POST /api/me/avatar`. Other staleness (counts) up to the TTL is accepted.
Login rate limit key: `rl:login:{lower(username)}` (§4).

---

## 7. Files and generated content

Common upload rules (endpoints 9 and 53):
- `multipart/form-data`, one part named `file`. Missing → `400`.
- Max file size **5 MiB (5,242,880 bytes)** → `413`. Nginx allows bodies up to 6 MiB.
- Type from **magic bytes**, not from the client header: JPEG (`FF D8 FF`) or PNG (`89 50 4E 47 0D 0A 1A 0A`). Other → `415`.
- Read width/height from the image header **before** full decode. Width or height > 4096 → `400` (decompression bomb guard). Corrupt image → `400`.
- Object keys are generated by the server (UUID v4). Never use the client file name.

### 7.1 Media upload (`POST /api/media`)
1. Validate (above). 2. Decode. 3. Thumbnail: fit inside 320×320, keep aspect ratio, never upscale; composite alpha on white; encode **JPEG quality 80**. Any resampling filter at least bilinear.
4. Upload original bytes unchanged to `media/{userId}/{uuid}.{jpg|png}` (content type `image/jpeg|image/png`) and thumbnail to `media/{userId}/{uuid}_thumb.jpg`.
5. `INSERT INTO media ... RETURNING ...`. `width/height` are the **original** dims. `size` = original bytes.

### 7.2 Avatar (`POST /api/me/avatar`)
Center-crop to a square (side = min(w,h)), resize to **128×128**, JPEG quality 85, upload to `avatars/{userId}.jpg` (overwrite), `UPDATE users SET avatar_key = 'avatars/{userId}.jpg'`, invalidate cache, return `Me`.

**PNG encoding (v1.1, all generated PNGs):** zlib/deflate **level 6** (the zlib default), any row-filter strategy. A faster level would make the render workload unequal.

### 7.3 Identicon (`GET /api/users/{id}/identicon.png`) — pixel exact
- `h = SHA-256(lower(username))` (bytes). Color `rgb(h[0], h[1], h[2])`. Background `rgb(240,240,240)`.
- Image 250×250, grid 5×5, cell 50×50 px. For row `r` in 0..4 and column `c` in 0..2: cell is ON when `h[3 + r*3 + c]` is **even**. ON cells at column `c` and mirrored column `4-c` are filled with the color.
- PNG, 8-bit RGB or RGBA, opaque. Headers: `Content-Type: image/png`, `Cache-Control: public, max-age=86400`.
- SQL: `SELECT username FROM users WHERE id = $1` (missing → 404).

### 7.4 Activity chart (`GET /api/users/{id}/activity.png`) — pixel exact
- Posts per UTC day for the last 30 days (index 0 = 29 days ago, index 29 = today). SQL in §8.
- Image 600×200, background white `rgb(255,255,255)`.
- Axis line: row `y = 190`, `x` from 5 to 594 inclusive, color `rgb(156,163,175)`.
- `max = max(counts)`. Bar height `h_i = max == 0 ? 0 : floor((counts_i * 170 + max/2) / max)` (integer math, round half up).
- Bar `i`: `x` from `10 + 19*i` to `10 + 19*i + 14` inclusive (15 px wide); `y` from `190 - h_i` to `189` inclusive; color `rgb(59,130,246)`.
- `Content-Type: image/png`, `Cache-Control: private, max-age=60`. Missing user → 404.

### 7.5 PDF export (`GET /api/me/export.pdf`)
- A4 portrait, 50 pt margins, built-in **Helvetica** (no font files). Characters outside Latin-1 → `?`.
- Content, top to bottom:
  - Title (18 pt): `Social export: @{username}`
  - Lines (11 pt): `Display name: …`, `Bio: …`, `Followers: n`, `Following: n`, `Posts: n`, `Generated: {timestamp}`
  - Heading (14 pt): `Recent posts`
  - Up to **100** latest posts, each: meta line (9 pt, gray) `{YYYY-MM-DD HH:MM} UTC · {like_count} likes · {comment_count} comments` (`·` may be `-`), then the body (11 pt), word-wrapped to the page width. New page when full.
- Headers: `Content-Type: application/pdf`, `Content-Disposition: attachment; filename="export-{username}.pdf"`.

---

## 8. Reference SQL

`$me` = authenticated user id. `$before` = cursor or NULL. `$limit` = page size.

**Post projection** (used by all `Post[]` endpoints; `{FROM_WHERE}` changes):

```sql
SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
       u.id AS author_id, u.username, u.display_name, u.avatar_key,
       m.id AS media_id, m.width AS media_width, m.height AS media_height,
       EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = $me) AS liked_by_me,
       EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = $me) AS bookmarked_by_me
FROM posts p
JOIN users u ON u.id = p.user_id
LEFT JOIN media m ON m.id = p.media_id
WHERE ... ORDER BY ... LIMIT $limit
```

| Endpoint | WHERE / ORDER |
|---|---|
| get post | `WHERE p.id = $id` |
| user posts | `WHERE p.user_id = $uid AND ($before::bigint IS NULL OR p.id < $before) ORDER BY p.id DESC` |
| home feed | **fan-in form below** (replaces `FROM posts p`; v1.1 change: the old `p.user_id IN (...)` form scanned ~25k rows per call) |
| global feed | `WHERE ($before::bigint IS NULL OR p.id < $before) ORDER BY p.id DESC` |
| search | `WHERE p.search @@ plainto_tsquery('english', $q) AND ($before::bigint IS NULL OR p.id < $before) ORDER BY p.id DESC` |
| hashtag | `JOIN post_hashtags ph ON ph.post_id = p.id JOIN hashtags h ON h.id = ph.hashtag_id WHERE h.tag = $tag AND (...p.id < $before) ORDER BY p.id DESC` |
| my likes | `JOIN likes lk ON lk.post_id = p.id WHERE lk.user_id = $me AND (... p.id < $before) ORDER BY p.id DESC` |
| my bookmarks | `JOIN bookmarks bk ON bk.post_id = p.id WHERE bk.user_id = $me AND (... p.id < $before) ORDER BY p.id DESC` |
| trending (PublicPost, no EXISTS) | `WHERE p.created_at > now() - interval '7 days' ORDER BY p.like_count DESC, p.id DESC LIMIT 20` |

**Home feed (fan-in)** — newest `$limit` ids per followed user (and me) via `posts_user_id`, then merge. 10–20× faster than a backward scan with a filter; same rows.
```sql
SELECT ...post columns + EXISTS as above...
FROM (
  SELECT fp.id FROM (SELECT $me::bigint AS uid UNION ALL SELECT followee_id FROM follows WHERE follower_id = $me) f
  CROSS JOIN LATERAL (
    SELECT id FROM posts WHERE user_id = f.uid AND ($before::bigint IS NULL OR id < $before) ORDER BY id DESC LIMIT $limit
  ) fp
  ORDER BY fp.id DESC LIMIT $limit
) ids
JOIN posts p ON p.id = ids.id
JOIN users u ON u.id = p.user_id
LEFT JOIN media m ON m.id = p.media_id
ORDER BY p.id DESC;
```

**Users**
```sql
-- UserPublic / Me
SELECT id, username, email, display_name, bio, avatar_key, follower_count, following_count, post_count, created_at
FROM users WHERE id = $1;                       -- or WHERE lower(username) = lower($1)
-- followers (following: swap follower_id/followee_id)
SELECT u.id, u.username, u.display_name, u.avatar_key
FROM follows f JOIN users u ON u.id = f.follower_id
WHERE f.followee_id = $1 AND ($before::bigint IS NULL OR f.follower_id < $before)
ORDER BY f.follower_id DESC LIMIT $limit;
-- relationship
SELECT EXISTS(SELECT 1 FROM follows WHERE follower_id = $me AND followee_id = $1),
       EXISTS(SELECT 1 FROM follows WHERE follower_id = $1 AND followee_id = $me);
-- mutuals
SELECT u.id, u.username, u.display_name, u.avatar_key
FROM follows a
JOIN follows b ON b.follower_id = a.followee_id AND b.followee_id = $1
JOIN users u ON u.id = a.followee_id
WHERE a.follower_id = $me ORDER BY u.id LIMIT 20;
-- suggestions (friends of friends)
SELECT u.id, u.username, u.display_name, u.avatar_key, count(*) AS mutual_count
FROM follows f1
JOIN follows f2 ON f2.follower_id = f1.followee_id
JOIN users u ON u.id = f2.followee_id
WHERE f1.follower_id = $me AND f2.followee_id <> $me
  AND NOT EXISTS (SELECT 1 FROM follows f3 WHERE f3.follower_id = $me AND f3.followee_id = f2.followee_id)
GROUP BY u.id ORDER BY mutual_count DESC, u.id ASC LIMIT 10;
-- user stats (two queries; 404 if first returns no row)
SELECT u.post_count, u.follower_count, u.following_count,
       COALESCE((SELECT sum(like_count)    FROM posts WHERE user_id = u.id), 0) AS likes_received,
       COALESCE((SELECT sum(comment_count) FROM posts WHERE user_id = u.id), 0) AS comments_received
FROM users u WHERE u.id = $1;
SELECT h.tag, count(*) AS c FROM post_hashtags ph
JOIN posts p ON p.id = ph.post_id JOIN hashtags h ON h.id = ph.hashtag_id
WHERE p.user_id = $1 GROUP BY h.tag ORDER BY c DESC, h.tag ASC LIMIT 5;
-- user search (escape '_' and '\' in q as LIKE literals!)
SELECT id, username, display_name, avatar_key FROM users
WHERE lower(username) LIKE lower($q_escaped) || '%' ORDER BY lower(username) LIMIT 20;
-- leaderboard
SELECT ...UserPublic columns... FROM users ORDER BY follower_count DESC, id ASC LIMIT 20;
-- activity (index = 29 - days_ago)
SELECT ((now() AT TIME ZONE 'UTC')::date - (created_at AT TIME ZONE 'UTC')::date) AS days_ago, count(*) AS n
FROM posts
WHERE user_id = $1 AND created_at >= (((now() AT TIME ZONE 'UTC')::date - 29)::timestamp AT TIME ZONE 'UTC')
GROUP BY 1;
```

**Writes**
```sql
-- create post (one transaction)
INSERT INTO posts (user_id, body, media_id) VALUES ($me, $body, $media_id) RETURNING id, created_at;
-- only when media_id is set, BEFORE the insert: SELECT 1 FROM media WHERE id = $media_id AND user_id = $me  (else 400)
-- only when tags exist:
WITH t AS (
  INSERT INTO hashtags (tag) SELECT unnest($tags::text[])
  ON CONFLICT (tag) DO UPDATE SET tag = EXCLUDED.tag RETURNING id
) INSERT INTO post_hashtags (post_id, hashtag_id) SELECT $post_id, id FROM t;
-- then return the post with the post projection (may be a second query)

-- edit post: UPDATE posts SET body = $2, updated_at = now() WHERE id = $1 AND user_id = $me;
--   (0 rows -> SELECT user_id to decide 404 vs 403); DELETE FROM post_hashtags WHERE post_id = $1; re-insert tags.
-- delete post: DELETE FROM posts WHERE id = $1 AND user_id = $me (0 rows -> 404 vs 403)

-- like (FK violation 23503 -> 404)
INSERT INTO likes (user_id, post_id) VALUES ($me, $1) ON CONFLICT DO NOTHING RETURNING post_id;
-- if a row was inserted:
INSERT INTO notifications (user_id, actor_id, type, post_id)
SELECT p.user_id, $me, 'like', p.id FROM posts p WHERE p.id = $1 AND p.user_id <> $me;
-- unlike
DELETE FROM likes WHERE user_id = $me AND post_id = $1;

-- follow: INSERT INTO follows (follower_id, followee_id) VALUES ($me, $1) ON CONFLICT DO NOTHING RETURNING followee_id;
--   if inserted: INSERT INTO notifications (user_id, actor_id, type) VALUES ($1, $me, 'follow');
-- comment: INSERT INTO comments (post_id, user_id, body) VALUES ($1, $me, $body) RETURNING id, created_at;
--   + notification like "like" with type 'comment'
-- delete comment:
DELETE FROM comments c USING posts p
WHERE c.id = $1 AND p.id = c.post_id AND (c.user_id = $me OR p.user_id = $me);
--   (0 rows -> SELECT 1 FROM comments WHERE id = $1 to decide 404 vs 403)
```
Likes/follows/comments + their notification run in **one transaction**.

**Notifications**
```sql
SELECT n.id, n.type, n.post_id, n.created_at, n.read_at IS NOT NULL AS read,
       u.id, u.username, u.display_name, u.avatar_key
FROM notifications n JOIN users u ON u.id = n.actor_id
WHERE n.user_id = $me AND ($before::bigint IS NULL OR n.id < $before)
ORDER BY n.id DESC LIMIT $limit;
SELECT count(*) FROM notifications WHERE user_id = $me AND read_at IS NULL;
UPDATE notifications SET read_at = now() WHERE user_id = $me AND read_at IS NULL;
```

**Messages**
```sql
-- conversations
WITH mine AS (
  SELECT id, sender_id, recipient_id, body, created_at, read_at,
         CASE WHEN sender_id = $me THEN recipient_id ELSE sender_id END AS other_id
  FROM messages WHERE sender_id = $me OR recipient_id = $me
), last AS (
  SELECT DISTINCT ON (other_id) * FROM mine ORDER BY other_id, id DESC
)
SELECT l.id, l.sender_id, l.recipient_id, l.body, l.created_at, l.read_at,
       u.id AS user_id, u.username, u.display_name, u.avatar_key,
       (SELECT count(*) FROM messages m
         WHERE m.sender_id = l.other_id AND m.recipient_id = $me AND m.read_at IS NULL) AS unread_count
FROM last l JOIN users u ON u.id = l.other_id
ORDER BY l.id DESC LIMIT 50;
-- thread
SELECT id, sender_id, recipient_id, body, created_at, read_at FROM messages
WHERE ((sender_id = $me AND recipient_id = $1) OR (sender_id = $1 AND recipient_id = $me))
  AND ($before::bigint IS NULL OR id < $before)
ORDER BY id DESC LIMIT $limit;
-- send
INSERT INTO messages (sender_id, recipient_id, body) VALUES ($me, $1, $body) RETURNING id, created_at;
-- read
UPDATE messages SET read_at = now() WHERE sender_id = $1 AND recipient_id = $me AND read_at IS NULL;
```

**Stats / trending**
```sql
SELECT (SELECT count(*) FROM users), (SELECT count(*) FROM posts), (SELECT count(*) FROM comments),
       (SELECT count(*) FROM likes), (SELECT count(*) FROM follows);
SELECT h.tag, count(*) AS post_count
FROM post_hashtags ph JOIN posts p ON p.id = ph.post_id JOIN hashtags h ON h.id = ph.hashtag_id
WHERE p.created_at > now() - interval '7 days'
GROUP BY h.tag ORDER BY post_count DESC, h.tag ASC LIMIT 10;
```

**Media**
```sql
INSERT INTO media (user_id, object_key, thumb_key, content_type, size_bytes, width, height)
VALUES (...) RETURNING id, created_at;
SELECT id, user_id, object_key, thumb_key, content_type, size_bytes, width, height, created_at FROM media WHERE id = $1;
```

---

## 9. Security checklist (reviewers check all)

- Parameterized SQL only. No string concatenation of user input into SQL (LIKE patterns escaped).
- JWT: HS256 only, `exp` checked, signature constant-time, `sub` validated. Secret only from env.
- bcrypt cost 10; dummy compare for unknown users; login rate limit.
- Never return `password_hash`. `email` only in `Me`.
- Ownership checks on PATCH/DELETE post, DELETE comment, media attach.
- Body size limits (JSON 64 KiB, upload 5 MiB); multipart parsing must not buffer unbounded data.
- Upload type by magic bytes; dimension check before decode; server-generated object keys.
- No stack traces / SQL errors in responses. Generic 500 body.
- Container runs as non-root; minimal runtime image; no secrets baked in the image.
- Dependencies pinned (lock files committed).
- Timeouts: DB statement timeout ≤ 30 s (or request timeout), S3 timeouts.

## 10. Implementation choices

| App | Runtime | HTTP | Postgres | Redis | S3 | Images | PDF |
|---|---|---|---|---|---|---|---|
| bun | Bun 1.4 | `Bun.serve` (routes), N workers with `reusePort` | `Bun.sql` | `Bun.redis` (`RedisClient`) | `Bun.S3Client` | `sharp` | `pdfkit` (or `pdf-lib`) |
| go | Go 1.25 | `net/http` (1.22+ patterns) | `pgx/v5` pgxpool | `go-redis/v9` | `minio-go/v7` | `image/*` + `x/image/draw` | `go-pdf/fpdf` |
| rust | Rust stable | `axum` + `tokio` | `sqlx` (runtime queries) or `tokio-postgres` + `deadpool` | `redis` (ConnectionManager) or `fred` | `rust-s3` or `aws-sdk-s3` | `image` | `printpdf` / `pdf-writer` |
| java | Java 21/25 | Spring Boot 3 WebMVC + virtual threads | JDBC + HikariCP (`JdbcClient`) | Lettuce / Jedis | MinIO Java SDK | `javax.imageio` / `java.awt` (headless) | OpenPDF or PDFBox |
| csharp | .NET 10 | ASP.NET Core Minimal API | Npgsql (+ Dapper allowed) | StackExchange.Redis | AWSSDK.S3 or Minio | SixLabors.ImageSharp | PdfSharp / QuestPDF |

Each app folder: `apps/<name>/` with `Dockerfile` (multi-stage, non-root, port 8080), source, lock file, `README.md` (versions, tuning, notes).
