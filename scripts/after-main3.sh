#!/usr/bin/env bash
# After scripts/after-main.sh (direct pass):
#  1. install bench/run.next.sh (per-step MinIO wipe for cpu, new render workload)
#  2. re-run rust/cpu and csharp/cpu (both were limited by growing MinIO PUT latency, not by the app)
#  3. render workload (no storage) for all apps
set -uo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.bun/bin:$PATH"
cd "$(dirname "$0")/.."
while pgrep -f 'scripts/after-main.sh' > /dev/null; do sleep 30; done
echo "[$(date)] after-main finished"
mv bench/run.next.sh bench/run.sh && chmod +x bench/run.sh
for l in rust csharp; do
  if [ -d "results/$l/cpu" ]; then mv "results/$l/cpu" "results/_$l-cpu-storage-$(date +%H%M)"; fi
done
CONFIRM_TRIES=10 bench/run.sh rust cpu
CONFIRM_TRIES=10 bench/run.sh csharp cpu
echo "[$(date)] cpu re-runs finished"
bench/run.sh all render
echo "[$(date)] render finished"
