import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseScript, readTestScript } from './script.js';
import { namePattern, type Adapter, type CommandSpec, type RawResult, type TestResult, type TestStatus } from './types.js';

export interface VitestInstall {
  /** Absolute path to vitest.mjs. */
  bin: string;
  version: string;
  major: number;
}

/** The project's own Vitest, found the way Node would resolve it from the project. */
export function findVitest(dir: string): VitestInstall {
  let pkgFile: string;
  try {
    pkgFile = createRequire(path.join(dir, 'package.json')).resolve('vitest/package.json');
  } catch {
    throw new Error(`tzfuzz: Vitest isn't installed for ${dir}. Install the project's dependencies first.`);
  }
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { version: string; bin?: string | Record<string, string> };
  const bin = typeof pkg.bin === 'string' ? pkg.bin : (pkg.bin?.vitest ?? 'vitest.mjs');
  return { bin: path.resolve(path.dirname(pkgFile), bin), version: pkg.version, major: Number.parseInt(pkg.version, 10) };
}

export const BROWSER_MODE_UNSUPPORTED = "Vitest browser mode is not supported: tests run in a real browser, where TZ and the fake clock don't reach";
export const BROWSER_LAUNCH_FAILURE = /Executable doesn't exist[\s\S]*playwright|playwright[\s\S]*Executable doesn't exist/i;
const CONFIG_NAMES = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.cts', 'vitest.config.js', 'vitest.config.mjs', 'vitest.config.cjs', 'vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs'];
const BROWSER_ENABLED = /\bbrowser\s*:\s*\{[^{}]*\benabled\s*:\s*true/;

function configEnablesBrowser(dir: string, script: string): boolean {
  const { args } = parseScript(script);
  if (args.some((arg) => arg === '--project' || arg.startsWith('--project='))) return false;
  const given = args.findIndex((arg) => arg === '--config' || arg === '-c');
  const names = given >= 0 && args[given + 1] ? [args[given + 1]] : CONFIG_NAMES;
  return names.some((name) => {
    const file = path.resolve(dir, name);
    return existsSync(file) && BROWSER_ENABLED.test(readFileSync(file, 'utf8'));
  });
}

const isVitest = (command: string) => /(^|[\\/])vitest(\.mjs|\.cmd)?$/.test(command);

// Subcommands: these become tzfuzz's `run`; the others can't be run as a normal test run.
const REPLACED_SUBCOMMANDS = new Set(['run', 'watch', 'dev']);
const UNSUPPORTED_SUBCOMMANDS = new Set(['related', 'bench', 'list', 'init']);

// Flags tzfuzz sets itself or that would break a run. Vitest throws when a single-value option is
// given twice, so the project's own copies must go. Each [name, whether its value can be the next word].
const REMOVED_FLAGS: [string, boolean][] = [
  ['--pool', true],
  ['--reporter', true],
  ['--reporters', true],
  ['--outputFile', true],
  ['--run', false],
  ['--watch', false],
  ['-w', false],
  ['--no-watch', false],
  ['--ui', false],
  ['--cache', false],
  ['--no-cache', false],
  ['--fsModuleCache', false],
  ['--no-fsModuleCache', false],
  ['--update', false],
  ['-u', false],
  // Each of these would quietly give a scenario partial or different results:
  ['--bail', true], // stops after a failure, leaving the remaining tests "pending"
  ['--retry', true], // a retry on a ticking clock can land past a boundary and hide the bug
  ['--shard', true], // runs only part of the suite
];
// Optional values: `--update` takes one of these, and `--changed` takes a git ref, as the next word.
const UPDATE_VALUES = new Set(['true', 'false', 'new', 'all', 'none']);
// Removed together with anything after a dot or `=`: tzfuzz sets coverage and the test order itself.
const REMOVED_PREFIXES = ['--coverage', '--no-coverage', '--outputFile.', '--sequence'];

// Also removed for a single-test re-run: Vitest throws if -t is given twice.
const NAME_FILTERS: [string, boolean][] = [['-t', true], ['--testNamePattern', true]];

function withoutRemovedFlags(args: string[], extra: [string, boolean][] = []): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--browser' || arg.startsWith('--browser=') || arg.startsWith('--browser.')) {
      throw new Error(`tzfuzz: ${BROWSER_MODE_UNSUPPORTED} (${arg})`);
    }
    if (REMOVED_PREFIXES.some((prefix) => arg === prefix || arg.startsWith(`${prefix}.`) || arg.startsWith(`${prefix}=`) || (prefix.endsWith('.') && arg.startsWith(prefix)))) {
      continue;
    }
    // --changed runs only files changed in git, so the set of tests would vary between runs.
    if (arg === '--changed' || arg.startsWith('--changed=')) {
      if (arg === '--changed' && i + 1 < args.length && !args[i + 1].startsWith('-')) i++;
      continue;
    }
    const removed = [...REMOVED_FLAGS, ...extra].find(([flag]) => arg === flag || arg.startsWith(`${flag}=`));
    if (!removed) {
      kept.push(arg);
      continue;
    }
    const [flag, takesValue] = removed;
    if (arg !== flag) continue; // the value was attached with =
    if (takesValue) i++;
    else if ((flag === '--update' || flag === '-u') && UPDATE_VALUES.has(args[i + 1])) i++;
  }
  return kept;
}

/**
 * The command for a Vitest script. The script's own args are kept (for example `--config`),
 * minus flags tzfuzz sets itself. No `--update`: its meaning changed between versions, and CI=1
 * already stops snapshot writes. `--no-fsModuleCache` only exists from Vitest 5.
 * A re-run of one test (`only`) is narrowed by name (-t) and by file: Vitest takes file filters
 * anywhere in the args, so only the target's file loads. A hook or file result has no name to
 * filter on, so its whole file runs.
 */
export function vitestCommand(
  script: string,
  resultsFile: string | undefined,
  vitest: Pick<VitestInstall, 'bin' | 'major'>,
  only?: Pick<TestResult, 'kind' | 'suites' | 'title' | 'file'>,
): CommandSpec {
  const { env, command, args } = parseScript(script);
  if (!isVitest(command)) {
    throw new Error(`tzfuzz: the test script isn't "vitest …": ${JSON.stringify(script)}`);
  }
  let rest = args;
  if (rest.length > 0 && UNSUPPORTED_SUBCOMMANDS.has(rest[0])) {
    throw new Error(`tzfuzz: "vitest ${rest[0]}" isn't a normal test run, so tzfuzz can't use it: ${JSON.stringify(script)}`);
  }
  if (rest.length > 0 && REPLACED_SUBCOMMANDS.has(rest[0])) rest = rest.slice(1);
  return {
    args: [
      vitest.bin,
      'run',
      ...withoutRemovedFlags(rest, only ? NAME_FILTERS : []),
      ...(resultsFile === undefined ? [] : ['--reporter=json', `--outputFile=${resultsFile}`]),
      // Forks, so the clock is installed: the vmThreads and vmForks pools have their own Date.
      '--pool=forks',
      '--coverage.enabled=false',
      // Set even when the script doesn't ask: a project's config can set retry, bail or shuffle too.
      '--retry=0',
      '--bail=0',
      '--sequence.shuffle=false', // ids for repeated names depend on the order
      '--no-cache', // the results cache is one shared file, and parallel runs would fight over it
      ...(vitest.major >= 5 ? ['--no-fsModuleCache'] : []),
      ...(only?.kind === 'test' ? ['-t', namePattern(only)] : []),
      ...(only ? [only.file] : []),
    ],
    env,
  };
}

interface JsonReport {
  testResults?: {
    name: string;
    status: string;
    message?: string;
    assertionResults?: { ancestorTitles?: string[]; title: string; fullName?: string; status: string; failureMessages?: string[] }[];
  }[];
}

const MAX_MESSAGE = 4000;
const STATUS: Record<string, TestStatus> = {
  passed: 'passed',
  failed: 'failed',
  skipped: 'skipped',
  pending: 'skipped',
  todo: 'skipped',
  disabled: 'skipped',
};

/** Reads Vitest's JSON report. */
export function parseVitestReport(json: string): RawResult[] {
  const report = JSON.parse(json) as JsonReport;
  if (!Array.isArray(report.testResults)) throw new Error('tzfuzz: the Vitest report has no "testResults" list');
  const results: RawResult[] = [];
  for (const file of report.testResults) {
    const tests = file.assertionResults ?? [];
    for (const test of tests) {
      const suites = test.ancestorTitles ?? [];
      const status = STATUS[test.status] ?? 'failed';
      const message =
        status !== 'failed' ? undefined : (test.failureMessages?.[0] ?? `Vitest reported status "${test.status}"`).slice(0, MAX_MESSAGE);
      results.push({
        file: file.name,
        name: [...suites, test.title].join(' '),
        suites,
        title: test.title,
        kind: 'test',
        status,
        ...(message === undefined ? {} : { message }),
      });
    }
    if (file.status !== 'failed' || tests.some((t) => STATUS[t.status] === 'failed' || !(t.status in STATUS))) continue;
    // The file failed but none of its tests did. With no tests, it failed to load. Otherwise a hook
    // failed: Vitest doesn't list hook errors per test, and keeps a message only for file-level hooks.
    results.push(
      tests.length === 0
        ? { file: file.name, name: '(file)', suites: [], title: '(file)', kind: 'file', status: 'failed', message: (file.message || 'failed to load').slice(0, MAX_MESSAGE) }
        : { file: file.name, name: '(hook)', suites: [], title: '(hook)', kind: 'hook', status: 'failed', message: (file.message || "a hook failed (Vitest's report doesn't say which)").slice(0, MAX_MESSAGE) },
    );
  }
  return results;
}

export const vitestAdapter: Adapter = {
  name: 'vitest',

  detect(dir) {
    try {
      return isVitest(parseScript(readTestScript(dir)).command);
    } catch {
      return false;
    }
  },

  command({ dir, resultsFile, only }) {
    const script = readTestScript(dir);
    if (configEnablesBrowser(dir, script)) throw new Error(`tzfuzz: ${BROWSER_MODE_UNSUPPORTED}`);
    return vitestCommand(script, resultsFile, findVitest(dir), only);
  },

  parse(resultsFile) {
    return parseVitestReport(readFileSync(resultsFile, 'utf8'));
  },
};
