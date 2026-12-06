# Social API — C# (.NET 10)

ASP.NET Core Minimal API implementation of `SPEC.md` (58 endpoints).

## Versions

| Item | Version |
|---|---|
| .NET SDK / runtime | SDK 10.0.404 → runtime 10.0.15 (`mcr.microsoft.com/dotnet/sdk:10.0.404-noble` → `mcr.microsoft.com/dotnet/aspnet:10.0.15-noble-chiseled`, both pinned by digest; non-root, no shell) |
| HTTP | Kestrel, HTTP/1.1 only, Minimal APIs with route groups |
| PostgreSQL | `Npgsql` 11.0.0 (`NpgsqlDataSource`, hand-written `NpgsqlDataReader` mapping, no ORM, no Dapper) |
| Redis | `StackExchange.Redis` 3.5.0 (one shared `ConnectionMultiplexer`) |
| S3 / MinIO | `AWSSDK.S3` 4.1.4 (`ForcePathStyle`, `ServiceURL = S3_ENDPOINT`) |
| Images | `SkiaSharp` 4.159.0 + `SkiaSharp.NativeAssets.Linux.NoDependencies` (MIT) |
| bcrypt | `BCrypt.Net-Next` 4.2.0 (`HashPassword(pw, 10)` / `Verify`, no "enhanced" mode) |
| JWT | hand-rolled HS256 (`HMACSHA256.HashData` + `CryptographicOperations.FixedTimeEquals`) |
| JSON | `System.Text.Json` source generation, `snake_case`, nulls written |
| PDF | `PdfPig` 0.1.16 (`PdfDocumentBuilder`, standard-14 Helvetica, Apache-2.0) |

Lock file: `packages.lock.json` (restore runs with `--locked-mode` in the Dockerfile).

## Layout

```
Program.cs              composition root: config, retries, Kestrel, middleware, routes
Config/AppConfig.cs     env vars only, fail fast
Infrastructure/         Db (data source + typed params), Cache (Redis), Storage (S3), AppServices
Auth/                   Jwt, auth middleware (endpoint metadata), Passwords (bcrypt)
Http/                   errors + exception middleware, JSON context, validation, paging, uploads
Data/Sql.cs             reference SQL (SPEC §8) and row mapping
Endpoints/              one static class per domain with MapXxx(...)
Imaging/                upload validation / thumbnail / avatar (Skia), identicon + chart (own PNG writer)
Pdf/PdfExport.cs        PDF export (PdfPig)
```

Handlers are plain `RequestDelegate`s (`(HttpContext) => Task`) registered with `MapMethods`, so there is
no parameter-binding code generation; they read route/query values directly and write JSON with
source-generated `JsonTypeInfo`. Auth is a middleware after routing: endpoints carry a `RequiresAuth`
metadata marker; the middleware verifies the JWT (no DB) and stores the user id in `HttpContext.Items`.

## Runtime tuning (2 vCPU / 1 GiB)

- Server GC, non-concurrent, `System.GC.HeapCount = 2` (fixed heap count, so DATAS is off),
  `System.GC.HeapHardLimitPercent = 60` (~614 MiB of the 1 GiB container; set in the csproj →
  `runtimeconfig.json`). The other ~40% is for memory the GC does not see: Skia bitmaps, Kestrel /
  Npgsql buffers, thread stacks, JIT code.
- Image decodes (thumbnail / avatar) run behind a `SemaphoreSlim` with one slot per CPU (2). The work is
  CPU-bound, so more parallelism gains nothing on 2 vCPU, and the gate bounds native Skia memory
  (a 4096x4096 upload decodes to 64 MiB + mipmaps) so the container is not OOM-killed.
- Tiered compilation + Dynamic PGO (defaults, set explicitly). JIT, not NativeAOT (no correctness risk).
- `InvariantGlobalization = true`.
- `ThreadPool.SetMinThreads(16, 16)`: bcrypt is ~50 ms of CPU on a pool thread; a higher minimum avoids
  the thread-pool hill-climbing delay for I/O continuations while bcrypt runs. bcrypt runs inline (not
  `Task.Run`): .NET has no event loop, `Task.Run` would only move it to another pool thread.
- Npgsql: `Max Pool Size = DB_POOL_MAX`, `Max Auto Prepare = 128`, `Auto Prepare Min Usages = 2`
  (all statements become server-side prepared statements), `No Reset On Close = true`,
  `Command Timeout = 30 s` (Postgres also has `statement_timeout = 30s`), `SSL Mode = Disable` and
  `GSS Encryption Mode = Disable` (private compose network, the server has neither; avoids the probes
  on every new physical connection).
- Redis: async timeout 2 s, `AbortOnConnectFail = false`; cache reads/writes fail open, cache writes are
  fire-and-forget.
- S3: request timeout 15 s, 2 retries; checksums only when required (MinIO compatibility).
- No request logging; log level Warning, to stderr.
- Kestrel: `MaxRequestBodySize = 6 MiB` (same as Nginx), no `Server` header.

## Notes and decisions

- **Images: SkiaSharp instead of ImageSharp.** ImageSharp 3.1.x (latest 3.1.12) has several open
  high-severity advisories reported by NuGet audit, and ImageSharp 4.x fails the build without a paid
  Six Labors license key. SkiaSharp (MIT) is used instead: `SKCodec` reads width/height from the header
  before decoding; thumbnails/avatars are drawn on a white surface (alpha composited on white) with
  bilinear + mipmap sampling and encoded as JPEG (q80 / q85).
- **Identicon / activity chart** pixels are written directly as PNG scanlines (filter type None) and
  encoded by a ~60-line PNG writer (8-bit RGB, zlib via `ZLibStream` with `CompressionLevel.Optimal`
  = zlib level 6, the same default level as Go `image/png` and sharp), so output pixels are exactly
  the computed values.
- **PDF: PdfPig** (`PdfDocumentBuilder` + `AddStandard14Font(Standard14Font.Helvetica)`): a Type1
  font reference only, no font file is embedded. A4 (595x842 pt), 50 pt margins, title 18 pt, info
  lines 11 pt, heading 14 pt, up to 100 posts with a 9 pt gray meta line and an 11 pt body,
  word-wrapped with the library's own Helvetica metrics (`MeasureText`, read once into a width table);
  new page when full. The meta line uses `·`.
  Limitation of PdfPig: its standard-14 writer always uses `/StandardEncoding`, which has no glyphs
  for most accented Latin-1 letters, and it writes some Latin-1 chars as wrong glyphs (e.g. `é` as
  `Ø`). Verified by a write/read round trip with PdfPig 0.1.16: all printable ASCII plus
  `¡¢£¤¥§¨ª«¯´¶·¸º»¿ÆØßæø` are shown correctly; every other char (non-Latin-1 as
  SPEC says, and the other Latin-1 letters such as `é`, `ü`) becomes `?`. Tabs / no-break spaces
  become spaces.
  (Before the review the app had a hand-written PDF writer; it was replaced because all other apps
  use a real PDF library.)
- Upload parsing streams the multipart body with `MultipartReader`; only the `file` part is kept in
  memory, capped at 5 MiB (413 above). Other parts are skipped without buffering.
- JSON bodies are read into a pooled buffer, max 64 KiB (413 above, also for chunked bodies).
- Timestamps are formatted by a custom converter as `yyyy-MM-ddTHH:mm:ss.fffZ` (truncated).

## Spec interpretations

- Login (SPEC §4): `username` not matching `^[A-Za-z0-9_]{3,30}$`, or `password` not a JSON string
  of 1..72 code points (missing, `null`, a number, ...), → `401` at once, with no Redis or DB call.
  The login body fields are read as `JsonElement` so a wrong JSON type is a failed login, not a `400`.
- Text input with NUL (U+0000) or a lone UTF-16 surrogate (JSON `"\ud800"` escape) → `400`
  (`Validation.IsCleanText`, used by every trimmed text field, passwords, email and `q`). Invalid
  UTF-8 in a JSON body → `400` (JSON reader); `%FF` in a URL is decoded to U+FFFD by ASP.NET.
  `GET /api/users/by-username/{username}` with a name that does not match the username regex → `404`
  without a query.
- Query `limit=` / `before=` present but empty or repeated → `400`.
- `PATCH /api/me` with `display_name: null` or `bio: null` is treated as "not given".
- `POST /api/posts` with `media_id <= 0` → `400` (same as "not mine").
- `GET /api/search/posts`: `q` is not trimmed; it must have 1..100 code points.
- Upload with an empty `file` part → `400`.
- A truncated / undecodable JPEG or PNG (header OK, data broken) → `400`.
- Request validation runs before ownership checks (e.g. `PATCH /api/posts/{id}` with an invalid body
  on someone else's post → `400`).
- Auth runs before path validation: an authenticated route with a bad path id and no token → `401`.

## Known limitations

- `POST /api/media` uploads both objects to S3 before the `INSERT`; if the insert fails, the two objects
  stay in the bucket (no cleanup job). The avatar object is overwritten in place.
- Full decode of a 4096x4096 upload needs ~64 MiB of native (Skia) memory per concurrent request; this
  memory is outside the GC heap limit.
- JPEG EXIF orientation is not applied to thumbnails/avatars (originals are stored unchanged).

## Review notes (independent code + security review)

Changed in the review: PDF export moved to PdfPig (fairness: all apps use a real PDF library);
login pre-validation (SPEC §4 update); NUL / lone-surrogate text → 400 (SPEC §2 update);
`POST /api/posts/{id}/comments` inserts the comment and reads the author in one statement (CTE, as
the Go and Rust apps do) instead of an extra `SELECT users` round trip; GC heap limit 75% → 60% plus
the decode gate (OOM safety); PNG scanlines written in place (one buffer copy less); base images
pinned by patch tag + digest and only the target CPU's Skia native library kept in the image;
DB / Redis URL errors reported as config errors at startup; readiness check without `.Result`.

## Run

```
scripts/dev.sh build csharp && scripts/dev.sh up csharp
scripts/dev.sh test csharp
```
