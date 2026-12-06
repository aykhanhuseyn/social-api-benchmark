# Benchmark harness

Finds, for every app and workload, the **highest constant request rate** the app sustains while:

| criterion | limit |
|---|---|
| p95 latency | < 500 ms |
| p99 latency | < 1000 ms |
| error rate (unexpected HTTP status) | < 1 % |
| dropped iterations (k6 could not start a request on time) | < 1 % of planned |

Method (inspired by the twelve-dollar-server challenge): warm up, **double** the rate until a step fails,
**binary search** between the last pass and the first fail until the gap is ≤ 10 % of the pass rate,
then **confirm** with a long hold at the best rate (step down 10 % and re-confirm if it fails).

```
start ─► warm-up 60 s (not scored)
      ─► 500 ✔ ─► 1000 ✔ ─► 2000 ✘          (double, 60 s each)
      ─► 1500 ✘ ─► 1250 ✔ ─► 1375 ✘          (binary search, gap ≤ 10 %)
      ─► confirm 1250 for 180 s ✔  ⇒ max_rps = 1250
```

## Run

Prerequisites on the Mac: Docker Desktop, bun, the infra up (`postgres redis minio`), and the bench template database:

```bash
docker compose -f infra/docker-compose.yml exec -T postgres sh /db/manage.sh template social_bench_tpl 1
```

```bash
bench/run.sh go                 # all 3 workloads for Go
bench/run.sh all mixed          # mixed workload for every language
bench/run.sh all                # everything (≈ 25–40 min per language and workload)
bun bench/summarize.ts          # rebuild results/summary.{json,md} (run.sh does it at the end)
```

`run.sh` **stops every `app-*` container**, resets `social_<lang>` from `social_bench_tpl`, flushes the app's Redis db,
starts the ONE app under test plus nginx, and drives load from the `k6` container through nginx (`http://nginx:80`).
Do not run it while other people use the apps. It is resumable: a workload with a `limit.json` is skipped (`FORCE=1` redoes it).
Ctrl-C stops k6 and the stats sampler.

Useful env (see the header of `run.sh` for all): `STEP_SECONDS=60`, `CONFIRM_SECONDS=180`, `WARMUP_SECONDS=60`,
`REST_SECONDS=10`, `GAP_PCT=10`, `START_MIXED=500`, `START_CACHED=2000`, `START_CPU=50`, `MAX_RATE`, `PRE_VUS`, `MAX_VUS`, `BUILD=1`.

Quick smoke run (minutes, not scored):

```bash
STEP_SECONDS=10 CONFIRM_SECONDS=15 WARMUP_SECONDS=5 REST_SECONDS=2 START_MIXED=50 MAX_RATE=200 bench/run.sh go mixed
```

Pipeline check against an already running dev app **without stopping or resetting anything** (results go to `results/_attach/`):

```bash
ATTACH=1 N_USERS=5000 N_POSTS=50000 STEP_SECONDS=5 CONFIRM_SECONDS=8 WARMUP_SECONDS=3 REST_SECONDS=1 \
  START_MIXED=10 MAX_RATE=40 bench/run.sh go mixed
```

Single k6 run by hand (e.g. 20 req/s for 10 s against the dev Go app on the compose network):

```bash
docker run --rm --network social_default -v "$PWD/bench:/bench" -w /bench grafana/k6:latest run \
  -e BASE_URL=http://app-go:8080 -e RATE=20 -e DURATION=10s -e N_USERS=5000 -e N_POSTS=50000 mixed.js
```

## Workloads

Each request is one k6 iteration (`constant-arrival-rate`), so `RATE` is requests per second. Requests are tagged
`name=<endpoint>`, so the summary has p50/p95/p99 and the error rate per endpoint. Every request checks its exact
expected status (200, 201 or 204); anything else is an error. JWTs are HS256-signed inside k6 (pool of 5,000 random
users out of 50,000, deterministic seed), so no login traffic is in the measurement.

| workload | what it stresses | mix (weight) |
|---|---|---|
| `mixed.js` | realistic social traffic, ~20 % writes, DB-bound | home feed 20, get post 10, get user (cached) 10, user posts 7, post comments 7, global feed 5, trending posts 3, trending hashtags 3, search 3, hashtag posts 3, notifications 4, unread count 3, conversations 2, suggestions 2, like/unlike 5, create post 3, create comment 3, follow/unfollow 2, send message 2, identicon 2, user stats 2 |
| `cached.js` | Redis cache path + JWT verify + JSON passthrough | get user (hot ids 1..1000) 40, user stats 15, leaderboard 15, trending posts 15, trending hashtags 15 |
| `cpu.js` | image decode/resize/encode, PNG and PDF generation | identicon 30, activity.png 25, media upload (800×600 JPEG, ~105 KB) 20, export.pdf 15, avatar upload 10 |

Data ranges: post ids 1..500,000 skewed to recent posts, user ids skewed to popular (low) ids, hashtags `tag1..tag200`
skewed to low numbers, search words from the seed word list (stop words removed).

## Output

```
results/<lang>/<workload>/
  meta.json                     image size, startup time to /health, idle memory
  warmup-*.json|log|stats.csv   not scored
  step-<rate>rps-<s>s.json      k6 step summary (latency, errors, dropped, per-endpoint)
  step-…​.stats.csv              docker stats every ~2 s: app, postgres, nginx, k6 (CPU %, memory)
  confirm-<rate>rps-<s>s.json   the long hold
  steps.tsv                     one line per step with the verdict
  limit.json                    max_rps + p50/p95/p99 + errors + avg/max app CPU & memory + postgres CPU
results/summary.json, results/summary.md   one table per workload
results/bench-run.log
```

Read the CPU columns to find the bottleneck: the app has 2 vCPUs (200 %), postgres 3 vCPUs (300 %).
If postgres is near 300 % while the app is well below 200 %, the database limited that run, not the language.

## Fairness and caveats

- **Docker Desktop on macOS**: all containers share one Linux VM (12 vCPU / ~7.7 GiB). k6, nginx and postgres compete
  with the app for host CPU, memory bandwidth and the VM's network stack. CPU limits are CFS quotas, not pinned cores.
  Absolute numbers are not comparable to bare-metal Linux; the **ranking** between languages is the useful result.
- Run nothing else heavy on the Mac during a run (no builds, no browser video, no other agents' load tests).
  Keep the Mac on power, lid open, Low Power Mode off; thermal throttling shows up as drift between steps.
- Every (lang, workload) starts from the same DB copy and an empty Redis db, and after a warm-up (JIT for Java/C#).
  Writes accumulate during a search (posts, likes, messages); all apps see the same pattern.
- `cpu.js` uploads ~105 KB per media upload into MinIO (≈ 20 % of requests). A long search stores a few GB in the
  `miniodata` volume; avatars overwrite one object per user.
- The bench hits the apps through nginx (keep-alive upstream), the same path for every app.
- k6 VUs: `PRE_VUS = clamp(RATE/10, 20, 500)`, `MAX_VUS = clamp(RATE, 100, 3000)`. If a step fails only because of
  dropped iterations while latency is low, raise `MAX_VUS`; if k6 itself is near its 300 % CPU limit, the load
  generator is the bottleneck (visible in `*.stats.csv`, row `social-k6-bench`).
- Pass/fail thresholds are evaluated over the whole step (60 s) including the first seconds of each step.
