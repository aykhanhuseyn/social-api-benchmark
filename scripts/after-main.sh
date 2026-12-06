#!/usr/bin/env bash
# Runs after the main benchmark finishes:
#  1. re-run rust/cpu (first run hit MinIO's HTTP 429 request limit; MinIO limit raised since)
#  2. supplementary pass: cached workload straight to the app (no nginx) to find each app's own ceiling
set -uo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.bun/bin:$PATH"
cd "$(dirname "$0")/.."
while pgrep -f 'bench/run.sh all all' > /dev/null; do sleep 30; done
echo "[$(date)] main run finished"
if [ -d results/rust/cpu ]; then mv results/rust/cpu "results/_rust-cpu-minio429-$(date +%H%M)"; fi
bench/run.sh rust cpu
echo "[$(date)] rust cpu re-run finished"
RESULTS_DIR=results/direct BASE_URL_OVERRIDE=http://app:8080 START_CACHED=8000 bench/run.sh all cached
echo "[$(date)] direct pass finished"
