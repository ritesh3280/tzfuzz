import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { finishResults, type Adapter, type TestResult } from './adapters/types.js';
import { BROWSER_LAUNCH_FAILURE, BROWSER_MODE_UNSUPPORTED } from './adapters/vitest.js';
import type { Scenario } from './scenarios.js';

export const REGISTER_URL = new URL('./clock/register.js', import.meta.url).href;
export const PYTHON_CLOCK_DIR = fileURLToPath(new URL('../python/clock', import.meta.url));
const INHERITED_PYTHON_CLOCK = /[\\/]python[\\/]clock[\\/]?$/;
// A register some parent tzfuzz run put in NODE_OPTIONS, in either --import form.
const INHERITED_REGISTER = /(^|\s)--import[=\s]+\S*\/dist\/clock\/register\.js(?=\s|$)/g;
const OUTPUT_TAIL = 64 * 1024;

/**
 * A clock-only run: the fake clock at `instant`, but the baseline's own zone (the user's TZ, or the
 * one the test script sets). Separates "breaks under tzfuzz" from "breaks in another zone".
 */
export interface ClockOnly {
  clockOnly: true;
  instant: number;
  tick: boolean;
}

/** What a run tests: a scenario, the clock alone, or nothing at all (null: the baseline). */
export type RunTarget = Scenario | ClockOnly | null;

export interface RunResult {
  /** null for the baseline: no fake clock, the project's own TZ. */
  scenario: RunTarget;
  /** 'error' when the run produced no usable results: a crash, a timeout, or no tests. */
  status: 'ok' | 'error';
  tests: TestResult[];
  /** Why the run is an error. */
  error?: string;
  exitCode: number | null;
  durationMs: number;
  /** The last 64 KB of the runner's stdout and stderr, for error messages. */
  output: string;
  /** Things the user should know, such as the project changing TZ itself. */
  warnings: string[];
  /**
   * Set when the project changed TZ during the run, so the scenario's zone wasn't really tested.
   * 'files': only those test files did it (node:test runs each file in its own process).
   * 'run': it can't be pinned to files (Vitest workers run many files), so the whole run counts.
   */
  zoneOverride: { scope: 'files'; files: string[] } | { scope: 'run' } | null;
}

/**
 * The environment for one run. Starts from `base` minus anything a parent tzfuzz run left in it,
 * adds the test script's own variables and CI=1, and for a scenario sets the zone and the fake
 * clock. The baseline (null) gets no clock and keeps the script's or the user's TZ. A clock-only
 * run gets the fake clock but keeps that same TZ, and has no zone to check.
 */
export function scenarioEnv(
  scenario: RunTarget,
  base: NodeJS.ProcessEnv,
  scriptEnv: Record<string, string> = {},
  /** Where the register reports the project changing TZ. */
  zoneReport?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries({ ...base, ...scriptEnv })) {
    // TZFUZZ_*: left by a parent tzfuzz run. NODE_TEST_*: set by node:test in its test processes; a
    // `node --test` that inherits NODE_TEST_CONTEXT acts as a child runner and never runs our reporter.
    if (!name.startsWith('TZFUZZ_') && !name.startsWith('NODE_TEST_')) env[name] = value;
  }
  // Stops watch modes and makes CI-aware tools behave the same way on every run.
  env.CI = '1';
  const nodeOptions = (env.NODE_OPTIONS ?? '').replace(INHERITED_REGISTER, ' ').replace(/\s+/g, ' ').trim();
  const pythonPath = env.PYTHONPATH === undefined ? [] : env.PYTHONPATH.split(path.delimiter).filter((entry) => !INHERITED_PYTHON_CLOCK.test(entry));
  if (scenario === null) {
    if (nodeOptions) env.NODE_OPTIONS = nodeOptions;
    else delete env.NODE_OPTIONS;
    if (pythonPath.length > 0) env.PYTHONPATH = pythonPath.join(path.delimiter);
    else delete env.PYTHONPATH;
    return env;
  }
  env.PYTHONPATH = [PYTHON_CLOCK_DIR, ...pythonPath].join(path.delimiter);
  env.TZFUZZ_NOW = String(scenario.instant);
  env.TZFUZZ_TICK = scenario.tick ? '1' : '0';
  if (!('clockOnly' in scenario)) env.TZ = scenario.zone;
  if (zoneReport && !('clockOnly' in scenario)) {
    env.TZFUZZ_ZONE = scenario.zone;
    env.TZFUZZ_REPORT = zoneReport;
  }
  // First, so the clock is installed before anything the project preloads with --import.
  env.NODE_OPTIONS = nodeOptions ? `--import ${REGISTER_URL} ${nodeOptions}` : `--import ${REGISTER_URL}`;
  return env;
}

interface Exit {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  output: string;
}

export function exitCause(exitCode: number | null, signal: NodeJS.Signals | null, alongsideOtherRuns: boolean): string {
  if (signal === null) return `exit code ${exitCode}`;
  if (signal !== 'SIGKILL') return `killed by ${signal}`;
  return alongsideOtherRuns
    ? 'killed by SIGKILL, likely out of memory; try --concurrency 1'
    : 'the suite itself was killed by SIGKILL, likely out of memory; give it more memory';
}

// Runs that are still going, so they can be killed if tzfuzz itself exits.
const active = new Set<ChildProcess>();
process.on('exit', () => {
  for (const child of active) killTree(child);
});

/**
 * Kills a run and everything it started. Each run is its own process group, because killing only
 * the runner left node:test's per-file child running forever. A grandchild that calls setsid
 * leaves the group and survives (rare for test runners). The Windows branch is untested.
 */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

function run(program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Exit> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    // detached: its own process group. windowsHide: on Windows, detached would otherwise open a
    // console window for every run.
    const child = spawn(program, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true, windowsHide: true });
    active.add(child);
    const keep = (chunk: string) => {
      output = (output + chunk).slice(-OUTPUT_TAIL);
    };
    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.on('error', (error) => keep(`\ntzfuzz: could not start the runner: ${error.message}\n`));
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      active.delete(child);
      // Anything the run left behind, such as a server a test started and never stopped.
      killTree(child);
      resolve({ exitCode, signal, timedOut, output });
    });
  });
}

/** One line the register wrote: a process saw TZ mean a different zone than the scenario. */
interface ZoneReport {
  file: string | null;
  expected: string;
  actual: string | null;
}

async function readZoneReports(file: string): Promise<ZoneReport[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return []; // no process saw a change
  }
  const reports: ZoneReport[] = [];
  for (const line of text.split('\n')) {
    try {
      if (line.trim()) reports.push(JSON.parse(line) as ZoneReport);
    } catch {
      // A torn line from a process that was killed mid-write: the others still count.
    }
  }
  return reports;
}

/** For example `sets TZ to "UTC" during the run, so tests ran in "UTC" instead of "Asia/Tokyo"`. */
function describeOverride({ expected, actual }: ZoneReport): string {
  const instead = `instead of ${JSON.stringify(expected)}`;
  if (actual === null) return `deletes TZ during the run, so tests ran in this machine's zone ${instead}`;
  if (actual === '') return `sets TZ to "" during the run, so tests ran in UTC ${instead}`;
  return `sets TZ to ${JSON.stringify(actual)} during the run, so tests ran in ${JSON.stringify(actual)} ${instead}`;
}

/**
 * Turns the register's reports into warnings and a zoneOverride. A report from a process
 * that names a test file in the results (a node:test file process, or a Vitest worker's current
 * file) covers only that file. Any other report, or reports from every file, cover the whole run.
 */
function zoneOverrideOf(reports: ZoneReport[], dir: string, tests: TestResult[]): Pick<RunResult, 'warnings' | 'zoneOverride'> {
  if (reports.length === 0) return { warnings: [], zoneOverride: null };
  const testFiles = new Set(tests.map((t) => t.file));
  const reported = reports.map((report) => {
    const file = report.file === null ? null : path.relative(dir, path.resolve(dir, report.file)).split(path.sep).join('/');
    return { report, where: file !== null && testFiles.has(file) ? file : null };
  });
  const files = new Set(reported.flatMap(({ where }) => (where === null ? [] : [where])));
  const wholeRun = reported.some(({ where }) => where === null) || files.size === testFiles.size;
  return {
    warnings: [...new Set(reported.map(({ report, where }) => `${wholeRun || where === null ? 'the project' : where} ${describeOverride(report)}`))],
    zoneOverride: wholeRun ? { scope: 'run' } : { scope: 'files', files: [...files].sort() },
  };
}

/**
 * The instant for the clock control: on June 15 of `year`, halfway between noon in the project's
 * own zone and noon UTC. Both clocks are then at least 5 hours from midnight, even at UTC+14, so
 * bugs that mix up local and UTC dates can't fire. Local noon alone isn't enough: in Kiritimati it
 * is 22:00 UTC the day before.
 *
 * The zone is the one the tests run in without tzfuzz: the user's TZ, or the one the test script
 * sets. Asks a Node process with the baseline's environment, because only Date knows: Intl reports
 * no zone for TZ values such as "asia/tokyo", which Date still uses.
 */
export function controlInstant(dir: string, adapter: Adapter, year: number): number {
  if (!Number.isInteger(year)) throw new RangeError(`tzfuzz: year must be a whole number, got ${year}`);
  const { env: scriptEnv } = adapter.command({ dir, resultsFile: path.join(tmpdir(), 'tzfuzz-unused.json') });
  const env = scenarioEnv(null, process.env, scriptEnv);
  const code = `process.stdout.write('\\ntzfuzz-noon:' + new Date(${year}, 5, 15, 12).getTime())`;
  const probe = spawnSync(process.execPath, ['-e', code], { cwd: dir, env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  // Anything the project preloads through NODE_OPTIONS may print first, so look for our line.
  const found = /tzfuzz-noon:(-?\d+)/.exec(probe.stdout ?? '');
  if (!found) {
    throw new Error(`tzfuzz: could not start Node with the project's environment: ${(probe.stderr || probe.error?.message || 'no output').trim()}`);
  }
  const localNoon = Number(found[1]);
  // Whole minutes apart (offsets are), so the midpoint is a whole number of milliseconds.
  return (localNoon + Date.UTC(year, 5, 15, 12)) / 2;
}

export interface RunOptions {
  /** Default 10 minutes. */
  timeoutMs?: number;
  /**
   * Re-run just this result from an earlier run. The returned tests are only this one (matched by
   * id), or the run is an error if it's missing.
   */
  only?: TestResult;
}

/**
 * Runs the project's tests under one scenario (or the baseline) and returns pass/fail per test.
 * A broken test script throws, since every run would fail the same way. Everything that goes wrong
 * during the run becomes status 'error', so a crash can never look like a pass or a fail.
 */
export async function runScenario(
  givenDir: string,
  adapter: Adapter,
  scenario: RunTarget,
  { timeoutMs = 10 * 60_000, only }: RunOptions = {},
): Promise<RunResult> {
  const started = performance.now();
  const dir = await realpath(givenDir);
  const tmp = await mkdtemp(path.join(tmpdir(), 'tzfuzz-'));
  try {
    const resultsFile = path.join(tmp, 'results.json');
    const zoneReport = path.join(tmp, 'zone-report.jsonl');
    const command = adapter.command({ dir, resultsFile, only });
    const env = scenarioEnv(scenario, process.env, command.env, zoneReport);
    const { exitCode, signal, timedOut, output } = await run(command.program ?? process.execPath, command.args, dir, env, timeoutMs);
    const reports = await readZoneReports(zoneReport);
    const alongsideOtherRuns = scenario !== null && !('clockOnly' in scenario);
    const done = { scenario, exitCode, output, durationMs: Math.round(performance.now() - started) };
    const failed = (error: string): RunResult => ({
      ...done,
      status: 'error',
      tests: [],
      error,
      ...zoneOverrideOf(reports, dir, []),
    });

    if (BROWSER_LAUNCH_FAILURE.test(output)) return failed(BROWSER_MODE_UNSUPPORTED);
    if (timedOut) return failed(`timed out after ${timeoutMs} ms`);
    let tests: TestResult[];
    try {
      tests = finishResults(adapter.parse(resultsFile, dir), dir);
    } catch (error) {
      return failed(`no usable results (${exitCause(exitCode, signal, alongsideOtherRuns)}): ${(error as Error).message}`);
    }
    if (only) {
      // Name and file filters can also run duplicates, same-named tests elsewhere, and whole files
      // for hooks: keep only the target.
      const target = tests.find((t) => t.id === only.id);
      if (!target) return failed(`test not found in the re-run: ${only.id}`);
      tests = [target];
    }
    if (tests.length === 0) return failed(`no tests ran (${exitCause(exitCode, signal, alongsideOtherRuns)})`);
    return { ...done, status: 'ok', tests, ...zoneOverrideOf(reports, dir, tests) };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
