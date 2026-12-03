#!/bin/bash
set -u
repo=$1 test=$2 pre=$3 concurrency=$4 dir=${5:--}
out=/out
step() { echo "$1" > "$out/step"; }
peak() { cat /sys/fs/cgroup/memory.peak 2>/dev/null || echo -; }

step clone
git clone --depth 1 -q "https://github.com/$repo.git" project || exit 10
cd project
git rev-parse HEAD > "$out/commit"

step install
if [ -f pnpm-lock.yaml ]; then install="pnpm install --frozen-lockfile || pnpm install"
elif [ -f yarn.lock ]; then install="yarn install --immutable || yarn install --frozen-lockfile"
elif [ -f package-lock.json ]; then install="npm ci --no-audit --no-fund"
else install="npm install --no-audit --no-fund"; fi
bash -c "$install" > "$out/install.log" 2>&1 || exit 11

if [ "$pre" != - ]; then
  step pre
  bash -c "$pre" > "$out/pre.log" 2>&1 || exit 12
fi
if [ "$dir" != - ]; then cd "$dir" || exit 13; fi
if [ "$test" != - ]; then
  node -e 'const f="package.json",p=JSON.parse(require("fs").readFileSync(f));p.scripts={...p.scripts,test:process.argv[1]};require("fs").writeFileSync(f,JSON.stringify(p,null,2))' "$test"
fi
node -p 'require("./package.json").scripts.test' > "$out/test-script"

step plain
start=$EPOCHREALTIME
CI=1 timeout 600 npm test > "$out/plain.log" 2>&1
code=$?
echo "$code $(node -p "($EPOCHREALTIME - $start).toFixed(1)")" > "$out/plain"

step tzfuzz
start=$(date +%s)
timeout 3600 tzfuzz . --concurrency "$concurrency" ${TZFUZZ_ARGS:-} > "$out/tzfuzz.out" 2> "$out/tzfuzz.err"
code=$?
echo "$code $(( $(date +%s) - start ))" > "$out/tzfuzz"
cp .tzfuzz/report.json .tzfuzz/report.md "$out/" 2>/dev/null
peak > "$out/memory.peak"
step done
exit 0
