// Loaded with `node --import` (usually through NODE_OPTIONS, so worker processes get it
// too) before any test code runs. Installs the fake clock if TZFUZZ_NOW is set.
import { appendFileSync } from 'node:fs';
import { clockFromEnv } from './env.js';
import { installClock } from './index.js';
import { zoneCheck } from './zone-check.js';

interface VitestWorkerState {
  filepath?: string;
  config?: { isolate?: boolean };
}

function runningFile(): string | null {
  const worker = (globalThis as { __vitest_worker__?: VitestWorkerState }).__vitest_worker__;
  if (worker === undefined) return process.argv[1] ?? null;
  return worker.config?.isolate === false ? null : (worker.filepath ?? null);
}

const options = clockFromEnv(process.env);
if (options) {
  // Set by tzfuzz's runner: the scenario's zone, and a file to report a project changing TZ itself.
  // Read now, before the project can touch the environment.
  const expected = process.env.TZFUZZ_ZONE;
  const reportFile = process.env.TZFUZZ_REPORT;
  const onUse =
    expected && reportFile
      ? zoneCheck(expected, (actual) => {
          // One short line per process: small appends to one file don't interleave.
          const line = { pid: process.pid, file: runningFile(), expected, actual: actual ?? null };
          appendFileSync(reportFile, `${JSON.stringify(line)}\n`);
        })
      : undefined;
  installClock({ ...options, onUse });
}
