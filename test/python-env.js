import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VENV = path.join(ROOT, '.tzfuzz', 'test-python');
const PYTHON = path.join(VENV, 'bin', 'python');
const LOCK = `${VENV}.lock`;
const PACKAGES = ['pytest==9.2.0', 'time-machine==3.6.0', 'pytest-rerunfailures==16.7'];

const ready = () => existsSync(PYTHON) && spawnSync(PYTHON, ['-c', 'import pytest, time_machine, pytest_rerunfailures'], { stdio: 'ignore' }).status === 0;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function create() {
  rmSync(VENV, { recursive: true, force: true });
  const steps = [
    ['python3', ['-m', 'venv', VENV]],
    [PYTHON, ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', ...PACKAGES]],
  ];
  for (const [program, args] of steps) {
    if (spawnSync(program, args, { stdio: 'ignore', timeout: 300_000 }).status !== 0) return false;
  }
  return ready();
}

export function testPython() {
  if (process.env.TZFUZZ_TEST_PYTHON) return process.env.TZFUZZ_TEST_PYTHON;
  if (ready()) return PYTHON;
  mkdirSync(path.dirname(VENV), { recursive: true });
  for (let waited = 0; waited < 300_000; waited += 500) {
    try {
      mkdirSync(LOCK);
    } catch {
      sleep(500);
      if (ready()) return PYTHON;
      continue;
    }
    try {
      return create() ? PYTHON : undefined;
    } finally {
      rmSync(LOCK, { recursive: true, force: true });
    }
  }
  return undefined;
}

export const NO_PYTHON = 'needs python3 with venv and network access for pytest and time-machine';
