import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { finishResults, type Adapter, type TestResult } from './adapters/types.js';
import type { Scenario } from './scenarios.js';

const REGISTER_URL = new URL('./clock/register.js', import.meta.url).href;
// A register some parent tzfuzz run put in NODE_OPTIONS, in either --import form.
const INHERITED_REGISTER = /(^|\s)--import[=\s]+\S*\/dist\/clock\/register\.js(?=\s|$)/g;
const OUTPUT_TAIL = 64 * 1024;

export interface RunResult {
  /** null for the baseline: no fake clock, the project's own TZ. */
  scenario: Scenario | null;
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
 * clock. The baseline (null) gets no clock and keeps the script's or the user's TZ.
 */
export function scenarioEnv(
  scenario: Scenario | null,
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
  if (scenario === null) {
    if (nodeOptions) env.NODE_OPTIONS = nodeOptions;
    else delete env.NODE_OPTIONS;
    return env;
  }
  env.TZ = scenario.zone;
  env.TZFUZZ_NOW = String(scenario.instant);
  env.TZFUZZ_TICK = scenario.tick ? '1' : '0';
  if (zoneReport) {
    env.TZFUZZ_ZONE = scenario.zone;
    env.TZFUZZ_REPORT = zoneReport;
  }
  // First, so the clock is installed before anything the project preloads with --import.
  env.NODE_OPTIONS = nodeOptions ? `--import ${REGISTER_URL} ${nodeOptions}` : `--import ${REGISTER_URL}`;
  return env;
}

interface Exit {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
}

function run(args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Exit> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const keep = (chunk: string) => {
      output = (output + chunk).slice(-OUTPUT_TAIL);
    };
    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', keep);
    // TODO(part 3): kill the whole process tree, not just the runner.
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (error) => keep(`\ntzfuzz: could not start the runner: ${error.message}\n`));
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, timedOut, output });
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
 * Turns the register's reports into warnings and a zoneOverride. A report from a process whose
 * argv[1] is a test file in the results (node:test runs each file in its own process) covers only
 * that file. Any other report (a Vitest worker, node:test with no isolation) covers the whole run.
 */
function zoneOverrideOf(reports: ZoneReport[], dir: string, tests: TestResult[]): Pick<RunResult, 'warnings' | 'zoneOverride'> {
  if (reports.length === 0) return { warnings: [], zoneOverride: null };
  const testFiles = new Set(tests.map((t) => t.file));
  const files = new Set<string>();
  let wholeRun = false;
  const warnings = new Set<string>();
  for (const report of reports) {
    const file = report.file === null ? null : path.relative(dir, path.resolve(dir, report.file)).split(path.sep).join('/');
    const where = file !== null && testFiles.has(file) ? file : null;
    if (where) files.add(where);
    else wholeRun = true;
    warnings.add(`${where ?? 'the project'} ${describeOverride(report)}`);
  }
  return {
    warnings: [...warnings],
    zoneOverride: wholeRun ? { scope: 'run' } : { scope: 'files', files: [...files].sort() },
  };
}

export interface RunOptions {
  /** Default 10 minutes. */
  timeoutMs?: number;
}

/**
 * Runs the project's tests under one scenario (or the baseline) and returns pass/fail per test.
 * A broken test script throws, since every run would fail the same way. Everything that goes wrong
 * during the run becomes status 'error', so a crash can never look like a pass or a fail.
 */
export async function runScenario(
  dir: string,
  adapter: Adapter,
  scenario: Scenario | null,
  { timeoutMs = 10 * 60_000 }: RunOptions = {},
): Promise<RunResult> {
  const started = performance.now();
  const tmp = await mkdtemp(path.join(tmpdir(), 'tzfuzz-'));
  try {
    const resultsFile = path.join(tmp, 'results.json');
    const zoneReport = path.join(tmp, 'zone-report.jsonl');
    const command = adapter.command({ dir, resultsFile });
    const env = scenarioEnv(scenario, process.env, command.env, zoneReport);
    const { exitCode, timedOut, output } = await run(command.args, dir, env, timeoutMs);
    const reports = await readZoneReports(zoneReport);
    const done = { scenario, exitCode, output, durationMs: Math.round(performance.now() - started) };
    const failed = (error: string): RunResult => ({
      ...done,
      status: 'error',
      tests: [],
      error,
      ...zoneOverrideOf(reports, dir, []),
    });

    if (timedOut) return failed(`timed out after ${timeoutMs} ms`);
    let tests: TestResult[];
    try {
      tests = finishResults(adapter.parse(resultsFile, dir), dir);
    } catch (error) {
      return failed(`no usable results (exit code ${exitCode}): ${(error as Error).message}`);
    }
    if (tests.length === 0) return failed(`no tests ran (exit code ${exitCode})`);
    return { ...done, status: 'ok', tests, ...zoneOverrideOf(reports, dir, tests) };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
