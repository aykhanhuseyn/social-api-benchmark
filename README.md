# Social API benchmark — Bun · Go · Rust · Java · C#

Five implementations of the **same** social media REST API (58 endpoints), tested to their limit with k6 under **identical resources**.
Inspired by the [$12 server challenge](https://github.com/arjaythedev/twelve-dollar-server-challenge).

```
            k6 (4 CPU) ──► nginx (2 CPU) ──► app (2 vCPU · 1 GiB)  ◄── one app at a time
                                              │
                    ┌─────────────────────────┼─────────────────────────┐
              PostgreSQL 17              Redis 7                 MinIO (S3)
            3 CPU · 2 GiB             1 CPU · 256 MiB          2 CPU · 1 GiB
         50k users · 500k posts       cache + rate limit       uploads, thumbs
              2M likes · 1M follows
```

## Results (SPEC v1.1, Apple M4 Pro, Docker Desktop)

Confirmed rate = highest k6 arrival rate held for 180 s with p95 < 500 ms, p99 < 1 s, errors < 1 %.

| Workload | Rust | Go | Bun | C# | Java | Limited by |
|---|---:|---:|---:|---:|---:|---|
| **Render** (PNG + PDF, no storage) | **6,500** | 2,500 | 2,125 | 2,125 | 1,187 | app CPU (all) |
| **CPU + uploads** (render + image upload to MinIO) | **1,440** | 550 | 810 | 1,300 | 600 | app CPU (Bun: upload latency) |
| **Cached reads, direct to app** | 28,800 | **30,000** | 27,000 | 24,000 | 21,600 | Java/C#: app CPU · others: k6/host |
| **Cached reads, via nginx** | **30,000** | 27,000 | **30,000** | 22,000 | 20,000 | Java/C#: app CPU · others: k6/host |
| **Mixed social traffic** (via nginx) | 5,832 | 4,592 | **6,480** | 5,248 | 5,500 | PostgreSQL CPU (all) |

| Footprint | Rust | Go | Bun | C# | Java |
|---|---:|---:|---:|---:|---:|
| Docker image | 57 MB | 25 MB | 354 MB | 221 MB | 597 MB |
| Start → healthy | 0.4 s | 0.4 s | 0.4 s | 0.9 s | 2.8 s |
| Idle memory | 19 MiB | 19 MiB | 60 MiB | 129 MiB | 564 MiB |

What the numbers say:

1. **CPU-bound work** (rendering, image processing): Rust is clearly fastest (2.6× Go on render). C# is strong on uploads (SkiaSharp). Java is last on rendering (ImageIO/AWT).
2. **Cached reads**: Java and C# reach their 2-CPU limit near 20–24k req/s. Rust, Go and Bun still have CPU left when the shared load generator on the same Mac saturates (~30k). On separate machines their limits would be higher.
3. **Realistic mixed traffic**: every app saturates the same PostgreSQL (3 cores) at 4.6–6.5k req/s. Here the database decides, not the language. The differences are small and partly noise (one run each).
4. **Footprint**: Go and Rust are tiny and start instantly. Java needs the most memory and start-up time.

The interactive report (charts, per-step latency, resources at each limit) is the dashboard published from `results/dashboard/*.csv`.

## What the load tests found and fixed (SPEC v1.0 → v1.1)

The first runs exposed architecture problems. Each was fixed in **all five** apps and re-tested (contract suite 511/511 for every app):

| Problem found under load | Fix |
|---|---|
| Home feed scanned ~25k rows per call (backward index scan + filter) | Fan-in query: newest N ids per followed user, then merge (10–20× faster, same rows) |
| **Cache stampede**: hot key expiry → all requests ran the same 80 ms aggregate, pool exhausted for seconds | Single-flight per cache key + `max_parallel_workers_per_gather=0` (mixed limit ~500 → ~6,000 req/s) |
| PNG compression differed (Go/Rust fastest level) → unfair render numbers | zlib level 6 for every app |
| NUL bytes / invalid text caused 500 (Rust, C#) | 400 for NUL/invalid UTF-8 everywhere |
| Long login usernames created big Redis rate-limit keys | Format pre-check → 401 before Redis |
| Bun never recovered after overload (unbounded image queue filled 1 GiB, page thrashing) | Bounded admission control with fast 503; recovers in < 2 s |
| MinIO throttled (HTTP 429) and slowed as objects piled up | Higher request limit; empty storage before every cpu step |

## Layout

```
SPEC.md                 the contract (endpoints, JSON, errors, cache rules, reference SQL, security checklist)
infra/                  docker-compose.yml (all limits), nginx.conf, db/ (schema, seed, manage.sh)
apps/{bun,go,rust,java,csharp}/   one app each: Dockerfile, source, lock file, README (versions, tuning, review log)
tests/contract.ts       511-check contract suite (bun)
bench/                  k6 workloads (mixed, cached, cpu, render), run.sh (limit search), tools.ts, summarize.ts
scripts/                dev.sh (build/up/test one app), rebuild-test-all.sh, export-dashboard.py
results/                raw k6 summaries, docker stats CSVs, limit.json per app/workload, dashboard CSVs
```

## Run it

```bash
docker compose -f infra/docker-compose.yml up -d postgres redis minio
docker compose -f infra/docker-compose.yml exec -T postgres sh /db/manage.sh template social_dev_tpl 0.1
docker compose -f infra/docker-compose.yml exec -T postgres sh /db/manage.sh template social_bench_tpl 1
scripts/rebuild-test-all.sh                # build, reset, start and contract-test every app
bench/run.sh all all                       # ~4 h: every app × mixed, cached, cpu
bench/run.sh all render                    # pure CPU workload
RESULTS_DIR=results/direct BASE_URL_OVERRIDE=http://app:8080 bench/run.sh all cached
python3 scripts/export-dashboard.py        # → results/dashboard/*.csv
```

Stop other containers first: the apps share the Docker VM CPU with everything else.

## Caveats

- Load generator, proxy, database and app share one machine (12 cores). This caps the cached workloads near 30k req/s.
- One run per app and workload; expect ±10 % noise, more on the database-bound mixed workload.
- The cpu + uploads workload depends on MinIO and the disk (the test Mac was 96 % full). Use **render** for raw CPU.
- Official `minio/minio` images are no longer published; `pgsty/minio` (community build of the same server) is used.
- Image libraries differ by design (sharp/libvips, pure Go, image + fast_image_resize, ImageIO, SkiaSharp) — that is part of what is measured.
