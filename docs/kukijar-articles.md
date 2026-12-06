# One API, Five Languages: Load Testing Bun, Go, Rust, Java and C#

<!-- 1 -->
**Same API, five languages. Which one holds the most traffic?**

I built one social media REST API five times: in **Bun, Go, Rust, Java and C#**. Same 58 endpoints, same JSON, same SQL, same database.

Then I gave each app the same box: **2 vCPU, 1 GiB RAM, 20 DB connections**. I pushed each one with k6 until it broke.

The API is a small Twitter: users, posts, likes, follows, comments, feeds, messages, notifications, search, trending, image uploads, PNG charts and PDF export.

```http
GET /api/feed?limit=20
Authorization: Bearer <jwt>
→ 200 [{"id": 812, "content": "...", "like_count": 4}]
```

A contract suite with 511 checks makes sure all five apps give the same answers. Only then the numbers are fair.

Code: https://github.com/aykhanhuseyn/social-api-benchmark

---

<!-- 2 -->
**How do you find the limit of an app?**

Limit = the highest constant request rate that the app holds for 180 s with:
- p95 < 500 ms
- p99 < 1 s
- errors < 1 %

The search:

```text
warm-up 60 s (not scored)
500 ✔ → 1000 ✔ → 2000 ✘      double the rate
1500 ✘ → 1250 ✔ → 1375 ✘     binary search, gap ≤ 10 %
confirm 1250 for 180 s ✔     limit = 1250 req/s
```

k6 uses `constant-arrival-rate`: 1 iteration = 1 request. When the app gets slow, k6 does not wait. Requests pile up and latency grows, the same as real traffic.

Before every run: a fresh copy of the database, an empty Redis, and **only one app running**. Java and C# get the warm-up for their JIT.

---

<!-- 3 -->
**The architecture**

```text
k6 (4 CPU) ─► nginx (2 CPU) ─► app (2 vCPU · 1 GiB)
                                    │
        ┌───────────────────────────┼──────────────────┐
  PostgreSQL 17                Redis 7             MinIO (S3)
  3 CPU · 2 GiB           cache, rate limit         uploads
```

Seed data: 50k users, 500k posts, 2M likes, 1M follows.

Rules from the spec, the same for every app:
- no ORM, the same reference SQL
- cache-aside in Redis, with the exact JSON body
- stateless JWT (HS256), bcrypt cost 10
- PNG with zlib level 6
- single-flight on cache miss

Everything runs in Docker Desktop on one Apple M4 Pro. So absolute numbers are not "server" numbers. The **ranking** is the useful result.

---

<!-- 4 -->
**The five apps**

Each app uses the normal, idiomatic stack of its language. No tricks.

```text
Rust  axum + tokio, tokio-postgres, image +
      fast_image_resize (SIMD), mimalloc
Go    net/http, pgx, pure-Go image, fpdf
Bun   Bun.serve, Bun.sql, built-in Redis + S3,
      sharp (libvips), N worker processes
Java  Spring Boot 3.5, Tomcat + virtual threads,
      JDBC/Hikari, ImageIO, PDFBox
C#    .NET 10 Minimal API, Npgsql,
      StackExchange.Redis, SkiaSharp
```

Footprint (image / start / idle RAM):

```text
Rust   57 MB  0.4 s   19 MiB
Go     25 MB  0.4 s   19 MiB
Bun   354 MB  0.4 s   60 MiB
C#    221 MB  0.9 s  129 MiB
Java  597 MB  2.8 s  564 MiB
```

Java uses half of its 1 GiB before the first request.

---

<!-- 5 -->
**Test 1: Render (pure CPU)**

Requests: identicon PNG, activity chart PNG, account PDF export. No database work, no storage.

```text
Rust  6,500 ████████████████████
Go    2,500 ████████
Bun   2,125 ███████
C#    2,125 ███████
Java  1,187 ████
```

Here every app hits its CPU wall: 200 % of 2 vCPU. So this test shows the raw speed of the language **plus its image and PDF libraries**.

Rust is 2.6× faster than Go. It is native code, it has no GC, and fast_image_resize uses SIMD.

Java is last. ImageIO/AWT is slow and makes a lot of garbage. The GC must clean it on the same 2 CPUs.

---

<!-- 6 -->
**Test 2: CPU + uploads**

The mix:
- identicon 30 %
- activity.png 25 %
- media upload 20 % (800×600 JPEG, ~105 KB)
- export.pdf 15 %
- avatar upload 10 %

An upload = decode JPEG → resize to thumbnail → encode → put to MinIO.

```text
Rust  1,440 ████████████████████
C#    1,300 ██████████████████
Bun     810 ███████████
Java    600 ████████
Go      550 ████████
```

C# moves from 4th to 2nd. SkiaSharp is native C++ and is very fast at decode and resize.

Go moves to last. Its JPEG decoder and resize are pure Go: safe and simple, but slow.

Note: this test also depends on MinIO and the disk. For raw CPU, use Test 1.

---

<!-- 7 -->
**Test 3: Cached reads**

Requests: get user (hot ids), user stats, leaderboard, trending posts, trending hashtags.

Path: verify JWT → Redis GET → send the JSON bytes as they are. No SQL.

```text
         direct   via nginx
Rust     28,800   30,000
Go       30,000   27,000
Bun      27,000   30,000
C#       24,000   22,000
Java     21,600   20,000
```

At the limit, Java and C# use **200 % CPU**: the app is full.

Rust, Go and Bun use only **100–130 % CPU** at ~30k. They did not break. k6, nginx and the app share one Mac, and the load generator hit its ceiling first. On separate machines, their limit is higher.

This test measures the cost of the framework per request.

---

<!-- 8 -->
**Test 4: Mixed social traffic**

The realistic test: 21 endpoints, ~20 % writes.

```text
home feed 20  get post 10  get user 10
user posts 7  comments 7   global feed 5
like/unlike 5 notifications 4 ... and more
```

```text
Bun   6,480 ████████████████████
Rust  5,832 ██████████████████
Java  5,500 █████████████████
C#    5,248 ████████████████
Go    4,592 ██████████████
```

Look at CPU at the limit:

```text
PostgreSQL  170–245 % of 300 %
Rust app     37 % of 200 %
Go app       54 %
Bun app      61 %
```

The apps wait. **PostgreSQL is the bottleneck for all five.** The gaps are small and partly noise (one run each, ±10 %).

Lesson: for a normal CRUD app, your SQL and indexes matter more than your language.

---

<!-- 9 -->
**Bottlenecks of each app**

- **Rust**: only CPU, on image work. On cached reads the load generator stopped first. Weak point: avatar upload p95 ~470 ms at the limit.
- **Go**: pure-Go image codecs. Last on uploads. But it had the lowest latency on mixed traffic (p95 2 ms).
- **Bun**: one JS thread per worker. sharp (libvips) is fast. Before the fix, an unbounded image queue filled the 1 GiB and Bun never recovered. Fix: admission control with a fast 503. Now it recovers in < 2 s.
- **Java**: memory (564 MiB idle), 2.8 s start, slow ImageIO. It is the first to use all 2 CPUs on cached reads.
- **C#**: framework cost per request: 200 % CPU at 22k cached req/s. Very strong on images (SkiaSharp).
- **All**: PostgreSQL on real traffic.

---

<!-- 10 -->
**Why they perform differently**

There are 3 kinds of work and 3 winners:

```text
CPU work     → native code, no GC, SIMD   → Rust
light I/O    → thin HTTP stack            → Rust, Go, Bun
DB work      → everybody waits on Postgres → nobody
```

The library is as important as the language: C# + Skia beats Java + ImageIO by 2× on uploads.

Load testing also found real bugs. I fixed them in all five apps:
- home feed scanned ~25k rows → fan-in query, **10–20× faster**
- **cache stampede**: one hot key expired, every request ran the same 80 ms query → single-flight. Mixed limit went from ~500 to ~6,000 req/s
- PNG compression level was not the same → zlib 6 for all
- Bun did not recover after overload → admission control

Takeaway: measure first. The bottleneck is rarely where you think.