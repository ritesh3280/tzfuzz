#!/bin/bash
set -u
here=$(cd "$(dirname "$0")" && pwd)
list=${1:-$here/repos.tsv}
results=${2:-$here/../../context/realworld}
concurrency=${CONCURRENCY:-3}
memory=${MEMORY:-3g}
cpus=${CPUS:-3}
min_free_gb=${MIN_FREE_GB:-15}
mkdir -p "$results/out"
grep -v '^#' "$list" | while IFS=$'\t' read -r repo test pre subdir; do
  [ -z "$repo" ] && continue
  name=${repo//\//__}
  [ -n "${subdir:-}" ] && [ "$subdir" != - ] && name="${name}__${subdir//\//_}"
  dir="$results/out/$name"
  [ -f "$dir/status" ] && continue
  free_gb=$(( $(df -k "$results" | awk 'NR==2 {print $4}') / 1048576 ))
  if [ "$free_gb" -lt "$min_free_gb" ]; then echo "stopping: only ${free_gb} GB free"; exit 3; fi
  rm -rf "$dir"; mkdir -p "$dir"
  echo "$(date +%H:%M:%S) $repo"
  start=$(date +%s)
  docker run --rm --memory "$memory" --memory-swap "$memory" --cpus "$cpus" -v "$dir":/out tzfuzz-rw \
    run-one "$repo" "${test:--}" "${pre:--}" "$concurrency" "${subdir:--}" < /dev/null > "$dir/container.log" 2>&1
  echo "$? $(( $(date +%s) - start ))" > "$dir/status"
done
