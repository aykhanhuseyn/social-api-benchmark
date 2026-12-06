#!/usr/bin/env bash
# After scripts/after-main.sh: re-run csharp/cpu with more confirm tries (its 180 s holds kept failing
# on p99 while 60 s steps passed, so 5 step-downs were not enough to find a sustained rate).
set -uo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.bun/bin:$PATH"
cd "$(dirname "$0")/.."
while pgrep -f 'scripts/after-main.sh' > /dev/null; do sleep 30; done
echo "[$(date)] after-main finished"
if [ -d results/csharp/cpu ]; then mv results/csharp/cpu "results/_csharp-cpu-5tries-$(date +%H%M)"; fi
CONFIRM_TRIES=12 bench/run.sh csharp cpu
echo "[$(date)] csharp cpu re-run finished"
