#!/usr/bin/env bash
# Dev helper for one app. Usage: scripts/dev.sh <cmd> <lang>
#   build  <lang>  docker build in background  -> .logs/build-<lang>.log  (then poll: status)
#   up     <lang>  (re)start the app container (after build), waits for /health
#   status <lang>  show build/up state + last log lines
#   logs   <lang>  last 80 lines of container logs                      -> .logs/app-<lang>.log
#   reset  <lang>  reset DB social_<lang> from dev template + flush redis db
#   test   <lang>  run contract tests against the app (background)      -> .logs/test-<lang>.log
#   psql   <lang> "<sql>"  run SQL in social_<lang>
#   stop   <lang>  stop only this app container
# Never stops postgres/redis/minio or other apps.
set -uo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.bun/bin:$PATH"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
mkdir -p .logs
DC="docker compose -f infra/docker-compose.yml"
cmd="${1:-}"; lang="${2:-}"
case "$lang" in
  bun) port=8081; rdb=0 ;; go) port=8082; rdb=1 ;; rust) port=8083; rdb=2 ;;
  java) port=8084; rdb=3 ;; csharp) port=8085; rdb=4 ;;
  *) echo "lang must be one of: bun go rust java csharp"; exit 2 ;;
esac
svc="app-$lang"

case "$cmd" in
  build)
    echo "BUILD START $(date)" > ".logs/build-$lang.log"
    ( nohup bash -c "$DC --profile $lang build --progress=plain $svc >> .logs/build-$lang.log 2>&1; echo \"BUILD EXIT \$? \$(date)\" >> .logs/build-$lang.log" < /dev/null > /dev/null 2>&1 & )
    echo "build started; poll: scripts/dev.sh status $lang"
    ;;
  up)
    $DC --profile "$lang" up -d --no-build --force-recreate "$svc" > ".logs/up-$lang.log" 2>&1
    echo "up exit $?"; tail -3 ".logs/up-$lang.log"
    for i in $(seq 1 60); do
      if curl -fsS "http://localhost:$port/health" > /dev/null 2>&1; then echo "healthy after ${i}s"; exit 0; fi
      sleep 1
    done
    echo "NOT healthy after 60s"; $DC --profile "$lang" logs --tail 40 "$svc"
    ;;
  status)
    echo "--- build log tail"; tail -15 ".logs/build-$lang.log" 2>/dev/null
    echo "--- container"; $DC --profile "$lang" ps -a "$svc" --format '{{.Name}} {{.Status}}'
    echo "--- health"; curl -sS -m 2 "http://localhost:$port/health" || true; echo
    ;;
  logs)
    $DC --profile "$lang" logs --tail 80 "$svc" > ".logs/app-$lang.log" 2>&1; tail -80 ".logs/app-$lang.log"
    ;;
  reset)
    $DC exec -T postgres sh /db/manage.sh reset "social_$lang" social_dev_tpl
    $DC exec -T redis redis-cli -n "$rdb" FLUSHDB
    ;;
  test)
    if [ ! -f tests/contract.ts ]; then echo "tests/contract.ts does not exist yet"; exit 1; fi
    ( cd tests && { [ -d node_modules ] || bun install > /dev/null 2>&1; } )
    echo "TEST START $(date) $lang" > ".logs/test-$lang.log"
    ( nohup bash -c "bun tests/contract.ts http://localhost:$port >> .logs/test-$lang.log 2>&1; echo \"TEST EXIT \$? \$(date)\" >> .logs/test-$lang.log" < /dev/null > /dev/null 2>&1 & )
    echo "tests started; read .logs/test-$lang.log"
    ;;
  psql)
    $DC exec -T postgres psql -U social -d "social_$lang" -c "${3:-select 1}"
    ;;
  stop)
    $DC --profile "$lang" stop "$svc"
    ;;
  *) sed -n '2,13p' "$0"; exit 2 ;;
esac
