#!/usr/bin/env bash
# Rebuild every app image, reset its dev DB, start it and run the contract suite.
# Usage: scripts/rebuild-test-all.sh [langs...]   (default: all) -> prints one SUMMARY line per app
set -uo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.bun/bin:$PATH"
cd "$(dirname "$0")/.."
DC="docker compose -f infra/docker-compose.yml"
langs=("$@"); [ ${#langs[@]} -eq 0 ] && langs=(bun go rust java csharp)
for l in "${langs[@]}"; do
  case $l in bun) p=8081;; go) p=8082;; rust) p=8083;; java) p=8084;; csharp) p=8085;; esac
  echo "== $l build"
  if ! $DC --profile "$l" build "app-$l" > ".logs/build-$l.log" 2>&1; then
    echo "BUILD FAILED ($l): see .logs/build-$l.log"; tail -20 ".logs/build-$l.log"; continue
  fi
  scripts/dev.sh reset "$l" > /dev/null 2>&1
  scripts/dev.sh up "$l" | tail -1
  bun tests/contract.ts "http://localhost:$p" 2>&1 | grep -E "^FAIL|SUMMARY"
done
echo "ALL DONE"
