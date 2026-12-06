#!/usr/bin/env bash
# Benchmark runner (macOS host, Docker Desktop). Works with the system bash 3.2.
#
#   bench/run.sh <lang|all> [mixed|cached|cpu|all]
#
# For each (lang, workload):
#   1. stop ALL app-* containers, reset DB social_<lang> from $TEMPLATE, FLUSHDB the app's Redis db,
#      start that ONE app, (re)start nginx, wait for http://localhost:8080/health/ready
#   2. record image size, startup time (to /health 200), idle memory          -> meta.json
#   3. warm-up (not scored)                                                    -> warmup-*.json
#   4. limit search: double until FAIL, binary search to <= GAP_PCT %          -> step-*.json
#   5. confirm the best rate with a long hold (step down 10 % on failure)      -> confirm-*.json
#   6. docker stats every ~2 s while k6 runs                                   -> *.stats.csv
#   7. results/<lang>/<workload>/limit.json, then results/summary.{json,md}
#
# PASS = p95 < 500 ms AND p99 < 1000 ms AND errors < 1 % AND dropped iterations < 1 % of planned.
#
# Env (defaults):  STEP_SECONDS=60 CONFIRM_SECONDS=180 WARMUP_SECONDS=60 REST_SECONDS=10 GAP_PCT=10
#   START_MIXED=500 START_CACHED=2000 START_CPU=50  (start rates, req/s)   WARMUP_RATE=<start/2>
#   MAX_RATE=200000 MIN_RATE=5 CONFIRM_TRIES=5  PRE_VUS / MAX_VUS (passed to k6 when set)
#   TEMPLATE=social_bench_tpl  BUILD=0 (1 = rebuild image)  FORCE=0 (1 = redo finished workloads)
#   N_USERS=50000 N_POSTS=500000 (must match TEMPLATE)
#   ATTACH=1  do NOT stop/reset/start anything: bench the already running app-<lang> directly
#             (BASE_URL defaults to http://app-<lang>:8080, no nginx). For pipeline checks only.
#
# Quick smoke run:  STEP_SECONDS=10 CONFIRM_SECONDS=15 WARMUP_SECONDS=5 REST_SECONDS=2 \
#                   START_MIXED=50 MAX_RATE=100 bench/run.sh go mixed
set -euo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.bun/bin:$PATH"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

DC=(docker compose -f infra/docker-compose.yml)
ALL_LANGS=(bun go rust java csharp)
ALL_WORKLOADS=(mixed cached cpu)

STEP_SECONDS=${STEP_SECONDS:-60}
CONFIRM_SECONDS=${CONFIRM_SECONDS:-180}
WARMUP_SECONDS=${WARMUP_SECONDS:-60}
REST_SECONDS=${REST_SECONDS:-10}
GAP_PCT=${GAP_PCT:-10}
MAX_RATE=${MAX_RATE:-200000}
MIN_RATE=${MIN_RATE:-5}
CONFIRM_TRIES=${CONFIRM_TRIES:-5}
TEMPLATE=${TEMPLATE:-social_bench_tpl}
BUILD=${BUILD:-0}
FORCE=${FORCE:-0}
N_USERS=${N_USERS:-50000}
N_POSTS=${N_POSTS:-500000}
JWT_SECRET=${JWT_SECRET:-bench-secret-0123456789abcdef0123456789abcdef}
K6_NAME=social-k6-bench
NGINX_URL=http://localhost:8080

usage() {
  sed -n '2,26p' "$0"
  exit 2
}

[ $# -ge 1 ] || usage
LANG_ARG=$1
WL_ARG=${2:-all}

LANGS=()
if [ "$LANG_ARG" = "all" ]; then LANGS=("${ALL_LANGS[@]}"); else LANGS=("$LANG_ARG"); fi
WORKLOADS=()
if [ "$WL_ARG" = "all" ]; then WORKLOADS=("${ALL_WORKLOADS[@]}"); else WORKLOADS=("$WL_ARG"); fi
for l in "${LANGS[@]}"; do
  case "$l" in bun | go | rust | java | csharp) ;; *) echo "unknown lang: $l" >&2; usage ;; esac
done
for w in "${WORKLOADS[@]}"; do
  case "$w" in mixed | cached | cpu | render) ;; *) echo "unknown workload: $w" >&2; usage ;; esac
done

PROFILES=()
for l in "${ALL_LANGS[@]}"; do PROFILES+=(--profile "$l"); done

if [ "${ATTACH:-0}" = "1" ]; then RESULTS_DIR=${RESULTS_DIR:-results/_attach}; else RESULTS_DIR=${RESULTS_DIR:-results}; fi
mkdir -p "$RESULTS_DIR"
RUN_LOG="$ROOT/$RESULTS_DIR/bench-run.log"

# ------------------------------------------------------------------------------------- helpers
log() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" | tee -a "$RUN_LOG" >&2; }
die() { log "ERROR: $*"; exit 1; }
now_ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time*1000'; }

port_of() { case $1 in bun) echo 8081 ;; go) echo 8082 ;; rust) echo 8083 ;; java) echo 8084 ;; csharp) echo 8085 ;; esac; }
rdb_of() { case $1 in bun) echo 0 ;; go) echo 1 ;; rust) echo 2 ;; java) echo 3 ;; csharp) echo 4 ;; esac; }
start_rate() {
  case $1 in
    mixed) echo "${START_MIXED:-500}" ;;
    cached) echo "${START_CACHED:-2000}" ;;
    cpu) echo "${START_CPU:-50}" ;;
    render) echo "${START_RENDER:-500}" ;;
  esac
}

# container name of a compose service (empty if not created)
cname() {
  local id
  id=$("${DC[@]}" "${PROFILES[@]}" --profile bench ps -q "$1" 2>/dev/null | head -n 1)
  if [ -n "$id" ]; then docker inspect -f '{{.Name}}' "$id" | sed 's#^/##'; fi
}

SAMPLER_PID=""
start_sampler() { # <csv> <container names...>
  local csv=$1
  shift
  echo "ts,container,cpu_pct,mem_usage,mem_pct" >"$csv"
  (
    while :; do
      running=$(docker ps --format '{{.Names}}' | grep -Fx -f <(printf '%s\n' "$@") || true)
      if [ -n "$running" ]; then
        ts=$(date +%s)
        # shellcheck disable=SC2086 # word splitting of container names is intended
        docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}},{{.MemPerc}}' $running 2>/dev/null |
          sed "s/^/$ts,/" >>"$csv" || true
      fi
      sleep 2
    done
  ) </dev/null >/dev/null 2>&1 &
  SAMPLER_PID=$!
}
stop_sampler() {
  if [ -n "$SAMPLER_PID" ]; then
    kill "$SAMPLER_PID" 2>/dev/null || true
    wait "$SAMPLER_PID" 2>/dev/null || true
    SAMPLER_PID=""
  fi
}

cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  stop_sampler
  docker rm -f "$K6_NAME" >/dev/null 2>&1 || true
  if [ $rc -ne 0 ]; then log "run.sh exited with code $rc"; fi
  exit $rc
}
trap cleanup EXIT
trap 'log "interrupted"; exit 130' INT TERM

wait_http() { # <url> <timeout_s> → prints elapsed ms, returns 1 on timeout
  local url=$1 timeout=$2 t0
  t0=$(now_ms)
  while :; do
    if curl -fsS -m 1 -o /dev/null "$url" 2>/dev/null; then
      echo $(($(now_ms) - t0))
      return 0
    fi
    if [ $(($(now_ms) - t0)) -gt $((timeout * 1000)) ]; then return 1; fi
    sleep 0.1
  done
}

# Recreate MinIO with an empty volume; with a lang, also re-create that app's bucket (the app is running).
wipe_minio() {
  "${DC[@]}" rm -sf minio >>"$RUN_LOG" 2>&1 || true
  docker volume rm -f social_miniodata >>"$RUN_LOG" 2>&1 || true
  "${DC[@]}" up -d --wait minio >>"$RUN_LOG" 2>&1 || die "minio did not become healthy"
  if [ -n "${1:-}" ]; then
    "${DC[@]}" exec -T minio sh -c "mc alias set local http://localhost:9000 minioadmin minioadmin >/dev/null 2>&1 && mc mb -p local/social-$1 >/dev/null 2>&1" || die "could not create bucket social-$1"
  fi
}

stop_apps() {
  "${DC[@]}" "${PROFILES[@]}" stop app-bun app-go app-rust app-java app-csharp >/dev/null 2>&1 || true
}

# ------------------------------------------------------------------------------------- phases
APP_CNAME=""
PG_CNAME=""
NGINX_CNAME=""
REDIS_CNAME=""
MINIO_CNAME=""

attach() { # <lang> <dir>: use the running app as is (no stop/reset/restart)
  local lang=$1 dir=$2
  APP_CNAME=$(cname "app-$lang")
  PG_CNAME=$(cname postgres)
  NGINX_CNAME=""
  [ -n "$APP_CNAME" ] || die "ATTACH=1 but app-$lang is not running"
  log "[$lang] ATTACH mode: using running container $APP_CNAME, BASE_URL=$BASE_URL (no reset, no nginx)"
  printf '{"lang":"%s","attach":true,"image_bytes":null,"startup_ms":null,"idle_mem":"","template":null,"step_seconds":%s,"confirm_seconds":%s,"started_at":"%s"}\n' \
    "$lang" "$STEP_SECONDS" "$CONFIRM_SECONDS" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$dir/meta.json"
}

prepare() { # <lang> <dir> <workload>
  local lang=$1 dir=$2 port rdb t_up0 t_up1 up_ms startup_ms img img_bytes idle_mem
  port=$(port_of "$lang")
  rdb=$(rdb_of "$lang")
  if [ "${ATTACH:-0}" = "1" ]; then
    attach "$lang" "$dir"
    return 0
  fi

  log "[$lang] stopping all app containers"
  stop_apps
  log "[$lang] reset DB social_$lang from $TEMPLATE"
  "${DC[@]}" exec -T postgres sh /db/manage.sh reset "social_$lang" "$TEMPLATE" | tee -a "$RUN_LOG"
  "${DC[@]}" exec -T redis redis-cli -n "$rdb" FLUSHDB >/dev/null
  # Object storage must be in the same (empty) state for every app. Before an upload-heavy workload,
  # recreate MinIO with a fresh volume (deleting 100k+ objects through the API is slow and the
  # background scanner would steal CPU). Apps create their bucket at startup.
  if [ "${3:-}" = "cpu" ] || [ "${WIPE_MINIO:-0}" = "1" ]; then
    log "[$lang] recreating MinIO with an empty volume"
    wipe_minio
  else
    "${DC[@]}" exec -T minio sh -c "mc alias set local http://localhost:9000 minioadmin minioadmin >/dev/null 2>&1 && mc rb --force local/social-$lang >/dev/null 2>&1" || true
  fi

  local build_flag=()
  if [ "$BUILD" = "1" ]; then build_flag=(--build); fi
  log "[$lang] starting app-$lang"
  t_up0=$(now_ms)
  "${DC[@]}" --profile "$lang" up -d --force-recreate ${build_flag[@]+"${build_flag[@]}"} "app-$lang" >>"$RUN_LOG" 2>&1
  t_up1=$(now_ms)
  startup_ms=$(wait_http "http://localhost:$port/health" 120) || die "app-$lang not healthy after 120 s"
  up_ms=$(($(now_ms) - t_up0))
  log "[$lang] healthy ${startup_ms} ms after container start (compose up → healthy: ${up_ms} ms; create: $((t_up1 - t_up0)) ms)"

  log "[$lang] (re)starting nginx"
  "${DC[@]}" --profile bench up -d --force-recreate nginx >>"$RUN_LOG" 2>&1
  wait_http "$NGINX_URL/health/ready" 60 >/dev/null || die "nginx → app not ready after 60 s ($NGINX_URL/health/ready)"

  APP_CNAME=$(cname "app-$lang")
  PG_CNAME=$(cname postgres)
  NGINX_CNAME=$(cname nginx)
  REDIS_CNAME=$(cname redis)
  MINIO_CNAME=$(cname minio)

  img=$("${DC[@]}" --profile "$lang" images -q "app-$lang" 2>/dev/null | head -n 1 || true)
  img_bytes=$(docker image inspect -f '{{.Size}}' "${img:-social-app-$lang}" 2>/dev/null || echo 0)
  sleep 5
  idle_mem=$(docker stats --no-stream --format '{{.MemUsage}}' "$APP_CNAME" 2>/dev/null || echo "")
  log "[$lang] image ${img_bytes} bytes, idle memory ${idle_mem}"

  printf '{"lang":"%s","image_bytes":%s,"startup_ms":%s,"compose_up_to_healthy_ms":%s,"idle_mem":"%s","template":"%s","step_seconds":%s,"confirm_seconds":%s,"warmup_seconds":%s,"started_at":"%s","app_container":"%s","host":"%s"}\n' \
    "$lang" "${img_bytes:-0}" "$startup_ms" "$up_ms" "$idle_mem" "$TEMPLATE" "$STEP_SECONDS" "$CONFIRM_SECONDS" \
    "$WARMUP_SECONDS" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$APP_CNAME" "$(uname -sm)" >"$dir/meta.json"
}

# run_k6 <lang> <workload> <phase> <rate> <seconds> → writes <phase>-<rate>rps-<secs>s.{json,log,stats.csv}
# and sets K6_JSON to the summary path. (Not called inside $(...) so traps and the sampler PID stay in this shell.)
K6_JSON=""
run_k6() {
  local lang=$1 wl=$2 phase=$3 rate=$4 secs=$5
  local dir="$RESULTS_DIR/$lang/$wl" base="$phase-${rate}rps-${secs}s"
  local extra=()
  if [ -n "${PRE_VUS:-}" ]; then extra+=(-e "PRE_VUS=$PRE_VUS"); fi
  if [ -n "${MAX_VUS:-}" ]; then extra+=(-e "MAX_VUS=$MAX_VUS"); fi
  rm -f "$dir/$base.json"
  docker rm -f "$K6_NAME" >/dev/null 2>&1 || true
  start_sampler "$dir/$base.stats.csv" "$APP_CNAME" "$PG_CNAME" "$NGINX_CNAME" "$K6_NAME" ${REDIS_CNAME:+"$REDIS_CNAME"} ${MINIO_CNAME:+"$MINIO_CNAME"}
  local rc=0
  "${DC[@]}" --profile bench run --rm --no-deps -T --name "$K6_NAME" -v "$ROOT/$RESULTS_DIR:/results" k6 \
    run --quiet --no-usage-report \
    -e BASE_URL="$BASE_URL" -e RATE="$rate" -e DURATION="${secs}s" \
    -e JWT_SECRET="$JWT_SECRET" -e N_USERS="$N_USERS" -e N_POSTS="$N_POSTS" \
    -e SUMMARY_OUT="/results/$lang/$wl/$base.json" ${extra[@]+"${extra[@]}"} \
    "/bench/$wl.js" >"$dir/$base.log" 2>&1 || rc=$?
  stop_sampler
  # k6 exits 99 when thresholds fail; that is a normal FAIL step, not an error
  if [ $rc -ne 0 ] && [ $rc -ne 99 ]; then log "[$lang/$wl] k6 exit code $rc (see $dir/$base.log)"; fi
  K6_JSON="$dir/$base.json"
}

# step <lang> <wl> <phase> <rate> <secs> → returns 0 on PASS
step() {
  local lang=$1 wl=$2 phase=$3 rate=$4 secs=$5 line rc=0
  # cpu workload: every step and confirm starts with empty object storage, so a fast app is not
  # slowed by the objects that earlier steps wrote (MinIO PUT latency grows with object count here)
  if [ "$wl" = "cpu" ] && [ "${ATTACH:-0}" != "1" ]; then wipe_minio "$lang"; fi
  log "[$lang/$wl] $phase rate=${rate}/s for ${secs}s ..."
  run_k6 "$lang" "$wl" "$phase" "$rate" "$secs"
  line=$(bun bench/tools.ts verdict "$K6_JSON") || rc=$?
  log "[$lang/$wl] $phase $line"
  printf '%s\t%s\t%s\t%s\n' "$phase" "$rate" "$secs" "$line" >>"$RESULTS_DIR/$lang/$wl/steps.tsv"
  return $rc
}

bench_one() { # <lang> <workload>
  local lang=$1 wl=$2 dir="$RESULTS_DIR/$1/$2"
  if [ -f "$dir/limit.json" ] && [ "$FORCE" != "1" ]; then
    log "[$lang/$wl] already done ($dir/limit.json), skipping (FORCE=1 to redo)"
    return 0
  fi
  mkdir -p "$dir"
  rm -f "$dir"/*.json "$dir"/*.log "$dir"/*.csv "$dir"/steps.tsv

  prepare "$lang" "$dir" "$wl"

  local rate pass=0 fail=0
  rate=$(start_rate "$wl")
  if [ "$WARMUP_SECONDS" -gt 0 ]; then
    local wr=${WARMUP_RATE:-$((rate / 2))}
    if [ "$wr" -lt 1 ]; then wr=1; fi
    log "[$lang/$wl] warm-up ${WARMUP_SECONDS}s at ${wr}/s (not scored)"
    run_k6 "$lang" "$wl" warmup "$wr" "$WARMUP_SECONDS"
    sleep "$REST_SECONDS"
  fi

  # 1) double until FAIL (or halve until PASS if the start rate already fails)
  while :; do
    if step "$lang" "$wl" step "$rate" "$STEP_SECONDS"; then
      pass=$rate
      if [ "$fail" -gt 0 ]; then break; fi
      if [ $((rate * 2)) -gt "$MAX_RATE" ]; then
        log "[$lang/$wl] reached MAX_RATE=$MAX_RATE"
        break
      fi
      rate=$((rate * 2))
    else
      fail=$rate
      if [ "$pass" -gt 0 ]; then break; fi
      rate=$((rate / 2))
      if [ "$rate" -lt "$MIN_RATE" ]; then
        log "[$lang/$wl] fails even below MIN_RATE=$MIN_RATE"
        break
      fi
    fi
    sleep "$REST_SECONDS"
  done

  # 2) binary search between last PASS and first FAIL until the gap <= GAP_PCT % of PASS
  if [ "$pass" -gt 0 ] && [ "$fail" -gt 0 ]; then
    while [ $(((fail - pass) * 100)) -gt $((GAP_PCT * pass)) ]; do
      sleep "$REST_SECONDS"
      local mid=$(((pass + fail) / 2))
      if [ "$mid" -le "$pass" ] || [ "$mid" -ge "$fail" ]; then break; fi
      if step "$lang" "$wl" step "$mid" "$STEP_SECONDS"; then pass=$mid; else fail=$mid; fi
    done
  fi

  # 3) confirm with a long hold; step down 10 % on failure
  local best=$pass confirmed=0 tries=0
  while [ "$best" -ge "$MIN_RATE" ] && [ "$tries" -lt "$CONFIRM_TRIES" ]; do
    sleep "$REST_SECONDS"
    if step "$lang" "$wl" confirm "$best" "$CONFIRM_SECONDS"; then
      confirmed=1
      break
    fi
    best=$((best * 90 / 100))
    tries=$((tries + 1))
  done

  bun bench/tools.ts finalize "$dir" "$lang" "$wl" "$best" "$confirmed" "$CONFIRM_SECONDS" 2>&1 | tee -a "$RUN_LOG"
}

# ------------------------------------------------------------------------------------- main
log "run.sh $* (step=${STEP_SECONDS}s confirm=${CONFIRM_SECONDS}s warmup=${WARMUP_SECONDS}s template=$TEMPLATE)"
command -v bun >/dev/null || die "bun not found"
docker info >/dev/null 2>&1 || die "docker is not running"

# infra must be up (no-op when it already runs; never recreates)
"${DC[@]}" up -d --no-recreate postgres redis minio >>"$RUN_LOG" 2>&1
has_tpl=$("${DC[@]}" exec -T postgres psql -U social -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$TEMPLATE'" | tr -d '[:space:]')
[ "$has_tpl" = "1" ] || die "template database $TEMPLATE does not exist (infra/db/manage.sh template $TEMPLATE 1)"

if [ ! -d tests/node_modules ]; then (cd tests && bun install >/dev/null); fi
bun bench/tools.ts fixtures | tee -a "$RUN_LOG"

for lang in "${LANGS[@]}"; do
  if [ "${ATTACH:-0}" = "1" ]; then BASE_URL=${BASE_URL_OVERRIDE:-http://app-$lang:8080}; else BASE_URL=${BASE_URL_OVERRIDE:-http://nginx:80}; fi
  for wl in "${WORKLOADS[@]}"; do
    bench_one "$lang" "$wl"
  done
done

bun bench/summarize.ts "$RESULTS_DIR" | tee -a "$RUN_LOG"
log "done. results in $RESULTS_DIR/summary.md"
