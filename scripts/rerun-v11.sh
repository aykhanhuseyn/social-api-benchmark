#!/usr/bin/env bash
# v1.1 re-runs: PNG level 6 for all (go/rust/java changed) + Bun admission control.
# Gate first (all apps must pass the contract suite), then render + cpu for bun, go, rust, java.
set -uo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.bun/bin:$PATH"
cd "$(dirname "$0")/.."
scripts/rebuild-test-all.sh > .logs/gate-v11.log 2>&1
if grep -E "^FAIL|BUILD FAILED" .logs/gate-v11.log > /dev/null || [ "$(grep -c 'SUMMARY: 511 passed, 0 failed' .logs/gate-v11.log)" != "5" ]; then
  echo "[$(date)] GATE FAILED, see .logs/gate-v11.log"; exit 1
fi
echo "[$(date)] gate passed (5 x 511/511)"
stamp=$(date +%H%M)
for l in bun go rust java; do
  for w in render cpu; do
    if [ -d "results/$l/$w" ]; then mv "results/$l/$w" "results/_v10-$l-$w-$stamp"; fi
  done
done
for l in bun go rust java; do CONFIRM_TRIES=10 bench/run.sh "$l" render; done
for l in bun go rust java; do CONFIRM_TRIES=10 bench/run.sh "$l" cpu; done
echo "[$(date)] v1.1 re-runs finished"
