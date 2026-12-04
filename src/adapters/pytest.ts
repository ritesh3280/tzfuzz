import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Adapter, CommandSpec, RawResult, TestResult } from './types.js';

export const RESULTS_PLUGIN_DIR = fileURLToPath(new URL('../../python/results', import.meta.url));

const CONFIGS: [file: string, section?: RegExp][] = [
  ['pytest.ini'],
  ['pyproject.toml', /^\[tool\.pytest\.ini_options\]/m],
  ['setup.cfg', /^\[tool:pytest\]/m],
  ['tox.ini', /^\[pytest\]/m],
  ['conftest.py'],
];

export function isPytestProject(dir: string): boolean {
  return CONFIGS.some(([file, section]) => {
    const full = path.join(dir, file);
    return existsSync(full) && (!section || section.test(readFileSync(full, 'utf8')));
  });
}

export function pythonFor(dir: string, given?: string): string {
  if (given) return given;
  return ['.venv/bin/python', 'venv/bin/python'].map((venv) => path.join(dir, venv)).find((python) => existsSync(python)) ?? 'python3';
}

const nodeIdOf = (dir: string, result: Pick<TestResult, 'file' | 'suites' | 'title'>) =>
  [path.resolve(dir, result.file), ...result.suites, result.title].join('::');

export function pytestAdapter(python?: string): Adapter {
  return {
    name: 'pytest',
    detect: isPytestProject,

    command({ dir, resultsFile, only }): CommandSpec {
      const collecting = resultsFile !== undefined;
      return {
        program: pythonFor(dir, python),
        args: [
          '-m',
          'pytest',
          '-p',
          'no:cacheprovider',
          '-p',
          'no:randomly',
          '--continue-on-collection-errors',
          '--maxfail=0',
          ...(collecting ? ['-p', 'tzfuzz_pytest', `--tzfuzz-results=${resultsFile}`] : []),
          ...(only?.kind === 'test' ? [nodeIdOf(dir, only)] : []),
        ],
        env: {
          PYTHONDONTWRITEBYTECODE: '1',
          ...(collecting
            ? {
                PYTHONPATH: [RESULTS_PLUGIN_DIR, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
                COVERAGE_FILE: path.join(path.dirname(resultsFile), '.coverage'),
              }
            : {}),
        },
      };
    },

    parse(resultsFile) {
      const parsed = JSON.parse(readFileSync(resultsFile, 'utf8')) as { tests?: unknown };
      if (!Array.isArray(parsed.tests)) throw new Error(`tzfuzz: ${resultsFile} has no "tests" list`);
      return parsed.tests as RawResult[];
    },
  };
}
