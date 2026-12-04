import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import type { Adapter, TestResult } from './adapters/types.js';
import { PYTHON_CLOCK_DIR, REGISTER_URL, runScenario } from './runner.js';
import { DEFAULT_ZONES, instantsFor, type Scenario } from './scenarios.js';
import { pool, type Failure, type FailureInScenario } from './sweep.js';
import { offsetMinutes, wallTime } from './tz.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const HOUR_PROBES = [1, 3, 6, 12, 24].map((hours) => hours * HOUR);
const DAY_PROBES = [3, 14, 60, 180].map((days) => days * DAY);
const SLOWEST_RUN_FOR_EXACT_EDGES = 30_000;
const SHORTEST_RUN_TIMEOUT = 10_000;
const RUN_TIMEOUT_PER_RERUN_MS = 10;

export type WindowKind = 'time-dependent' | 'zone-only' | 'unknown';
export type EdgePrecision = 'minute' | 'coarse';

export interface FailingWindow {
  kind: WindowKind;
  zone: string;
  tick: boolean;
  firstFailingInstant: number | null;
  firstPassingInstantAfter: number | null;
  underAMinute: boolean;
  edgePrecision: EdgePrecision;
}

export interface Stopped {
  step: 'window' | 'zones';
  reason: string;
}

export interface WindowSearch {
  window: FailingWindow;
  runs: number;
  stopped?: Stopped;
}

export interface ShrinkBudget {
  runsPerFailure?: number;
  timePerFailureMs?: number;
  now?: () => number;
}

export interface RunnerOptions extends ShrinkBudget {
  dir: string;
  adapter: Adapter;
  run?: typeof runScenario;
}

export interface FailureRunner {
  failsIn(scenario: Scenario): Promise<boolean>;
  readonly state: { runs: number; slowestRunMs: number };
}

export interface WindowOptions extends RunnerOptions {
  runner?: FailureRunner;
}

export interface ZoneOptions extends WindowOptions {
  year: number;
}

export type ZoneStatus = 'failed' | 'passed' | 'not applicable' | 'not checked';

export interface ZoneResult {
  zone: string;
  status: ZoneStatus;
  instant: number | null;
  offsetMinutes: number | null;
  reason?: string;
}

export type ZoneSummary = 'every-zone' | 'ahead-of-utc' | 'behind-utc' | 'not-utc' | 'listed';

export interface ZoneSearch {
  zones: ZoneResult[];
  summary: ZoneSummary;
  runs: number;
  stopped?: Stopped;
}

export type FailingStart = Pick<FailureInScenario, 'scenario' | 'result' | 'rerunMs'>;

export function runTimeoutMs(rerunMs: number | undefined): number {
  return Math.max(SHORTEST_RUN_TIMEOUT, RUN_TIMEOUT_PER_RERUN_MS * (rerunMs ?? 0));
}

class OutOfRuns extends Error {}
class NoResult extends Error {}

function onMinuteGrid(instant: number): number {
  return Math.floor(instant / MINUTE) * MINUTE;
}

function scenarioAt(scenario: Scenario, instant: number): Scenario {
  return { ...scenario, instant, id: `${scenario.zone}@${new Date(instant).toISOString()}` };
}

export function failureRunner(start: FailingStart, options: RunnerOptions): FailureRunner {
  const { dir, adapter, run = runScenario, runsPerFailure = 60, timePerFailureMs = 5 * 60_000, now = () => performance.now() } = options;
  const deadline = now() + timePerFailureMs;
  const timeoutMs = runTimeoutMs(start.rerunMs);
  const state = { runs: 0, slowestRunMs: 0 };
  const failsIn = async (scenario: Scenario): Promise<boolean> => {
    if (state.runs >= runsPerFailure) throw new OutOfRuns(`used all ${runsPerFailure} runs`);
    if (now() >= deadline) throw new OutOfRuns(`used all ${timePerFailureMs} ms`);
    state.runs++;
    const result = await run(dir, adapter, scenario, { timeoutMs, only: start.result });
    state.slowestRunMs = Math.max(state.slowestRunMs, result.durationMs);
    const status: TestResult['status'] | undefined = result.tests[0]?.status;
    if (result.status === 'error') throw new NoResult(`a run failed to produce a result: ${result.error}`);
    if (status === 'failed') return true;
    if (status === 'passed') return false;
    throw new NoResult(`a run reported the test as ${status}`);
  };
  return { failsIn, state };
}

export async function findWindow(start: FailingStart, options: WindowOptions): Promise<WindowSearch> {
  const failing = start.scenario.instant;
  const runner = options.runner ?? failureRunner(start, options);
  const runsBefore = runner.state.runs;
  const failsAt = (instant: number) => runner.failsIn(scenarioAt(start.scenario, instant));
  const found: { passingBefore: number | null; passingAfter: number | null; firstFailing: number | null; firstPassingAfter: number | null } = {
    passingBefore: null,
    passingAfter: null,
    firstFailing: null,
    firstPassingAfter: null,
  };

  const firstPassingProbe = async (direction: -1 | 1, offsets: number[]): Promise<number | null> => {
    for (const offset of offsets) {
      const instant = failing + direction * offset;
      if (!(await failsAt(instant))) return instant;
    }
    return null;
  };

  const passesADayAway = async (instant: number, isOnTheRightSide: (instant: number) => boolean): Promise<number | null> =>
    isOnTheRightSide(instant) && !(await failsAt(instant)) ? instant : null;

  const flipBetween = async (fails: number, passes: number): Promise<{ fails: number; passes: number }> => {
    while (Math.abs(passes - fails) > MINUTE) {
      const low = Math.min(fails, passes);
      const high = Math.max(fails, passes);
      let middle = onMinuteGrid((low + high) / 2);
      if (middle <= low) middle += MINUTE;
      if (middle >= high) break;
      if (await failsAt(middle)) fails = middle;
      else passes = middle;
    }
    return { fails, passes };
  };

  let stopped: Stopped | undefined;
  try {
    found.passingBefore = await firstPassingProbe(-1, HOUR_PROBES);
    found.passingAfter = await firstPassingProbe(1, HOUR_PROBES);
    if (found.passingBefore === null && found.passingAfter !== null) {
      found.passingBefore = await passesADayAway(found.passingAfter - DAY, (instant) => instant < failing);
    }
    if (found.passingAfter === null && found.passingBefore !== null) {
      found.passingAfter = await passesADayAway(found.passingBefore + DAY, (instant) => instant > failing);
    }
    found.passingBefore ??= await firstPassingProbe(-1, DAY_PROBES);
    found.passingAfter ??= await firstPassingProbe(1, DAY_PROBES);
    if (found.passingBefore !== null) found.firstFailing = (await flipBetween(failing, found.passingBefore)).fails;
    if (found.passingAfter !== null) found.firstPassingAfter = (await flipBetween(failing, found.passingAfter)).passes;
  } catch (error) {
    if (!(error instanceof OutOfRuns || error instanceof NoResult)) throw error;
    stopped = { step: 'window', reason: error.message };
  }

  const neitherSidePassed = found.passingBefore === null && found.passingAfter === null;
  const window: FailingWindow = {
    kind: !neitherSidePassed ? 'time-dependent' : stopped ? 'unknown' : 'zone-only',
    zone: start.scenario.zone,
    tick: start.scenario.tick,
    firstFailingInstant: found.firstFailing,
    firstPassingInstantAfter: found.firstPassingAfter,
    underAMinute:
      found.firstFailing !== null && found.firstPassingAfter !== null && found.firstPassingAfter - found.firstFailing <= MINUTE,
    edgePrecision: runner.state.slowestRunMs > SLOWEST_RUN_FOR_EXACT_EDGES ? 'coarse' : 'minute',
  };
  return { window, runs: runner.state.runs - runsBefore, ...(stopped ? { stopped } : {}) };
}

export function changeKindOf(key: string): 'gap' | 'overlap' | null {
  if (key.startsWith('gap-')) return 'gap';
  if (key.startsWith('overlap-')) return 'overlap';
  return null;
}

export function ownScenario(zone: string, like: Scenario, year: number): Scenario | null {
  const kind = changeKindOf(like.key);
  const own = instantsFor(zone, year).find((candidate) => candidate.category === like.category && changeKindOf(candidate.key) === kind);
  return own ? { ...own, zone, id: `${zone}@${own.key}` } : null;
}

export function summarizeZones(zones: readonly ZoneResult[], testedOnDifferentDates = false): ZoneSummary {
  const applicable = zones.filter((zone) => zone.status !== 'not applicable');
  if (applicable.some((zone) => zone.status === 'not checked')) return 'listed';
  if (!applicable.some((zone) => zone.status === 'failed')) return 'listed';
  if (applicable.every((zone) => zone.status === 'failed')) return 'every-zone';
  if (testedOnDifferentDates) return 'listed';
  const failsExactlyWhere = (offsetRule: (offset: number) => boolean) =>
    applicable.every((zone) => (zone.status === 'failed') === offsetRule(zone.offsetMinutes as number));
  if (failsExactlyWhere((offset) => offset > 0)) return 'ahead-of-utc';
  if (failsExactlyWhere((offset) => offset < 0)) return 'behind-utc';
  if (failsExactlyWhere((offset) => offset !== 0)) return 'not-utc';
  return 'listed';
}

export async function findZones(start: FailingStart, options: ZoneOptions): Promise<ZoneSearch> {
  const runner = options.runner ?? failureRunner(start, options);
  const runsBefore = runner.state.runs;
  const zoneNames = [...new Set([...DEFAULT_ZONES, start.scenario.zone])].sort();
  const zones: ZoneResult[] = [];
  let stopped: Stopped | undefined;
  for (const zone of zoneNames) {
    const scenario = ownScenario(zone, start.scenario, options.year);
    if (!scenario) {
      zones.push({ zone, status: 'not applicable', instant: null, offsetMinutes: null });
      continue;
    }
    const tested = { zone, instant: scenario.instant, offsetMinutes: offsetMinutes(scenario.instant, zone) };
    try {
      zones.push({ ...tested, status: (await runner.failsIn(scenario)) ? 'failed' : 'passed' });
    } catch (error) {
      if (error instanceof NoResult) zones.push({ ...tested, status: 'not checked', reason: error.message });
      else if (error instanceof OutOfRuns) {
        stopped ??= { step: 'zones', reason: error.message };
        zones.push({ ...tested, status: 'not checked', reason: error.message });
      } else throw error;
    }
  }
  return { zones, summary: summarizeZones(zones, changeKindOf(start.scenario.key) !== null), runs: runner.state.runs - runsBefore, ...(stopped ? { stopped } : {}) };
}

const SHELL_SAFE = /^[A-Za-z0-9_\-+=.,:/@%]+$/;

export function shellQuote(word: string): string {
  return SHELL_SAFE.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

const twoDigits = (value: number) => String(value).padStart(2, '0');

export function localIso(instant: number, zone: string): string {
  const wall = wallTime(instant, zone);
  const offset = offsetMinutes(instant, zone);
  const sign = offset < 0 ? '-' : '+';
  const millis = wall.ms === 0 ? '' : `.${String(wall.ms).padStart(3, '0')}`;
  const date = `${String(wall.year).padStart(4, '0')}-${twoDigits(wall.month)}-${twoDigits(wall.day)}`;
  const time = `${twoDigits(wall.hour)}:${twoDigits(wall.minute)}:${twoDigits(wall.second)}${millis}`;
  return `${date}T${time}${sign}${twoDigits(Math.floor(Math.abs(offset) / 60))}:${twoDigits(Math.abs(offset) % 60)}`;
}

export function registerSpecifier(dir: string): string {
  try {
    const installed = createRequire(path.join(dir, 'package.json')).resolve('tzfuzz/register');
    return realpathSync(installed) === realpathSync(fileURLToPath(REGISTER_URL)) ? 'tzfuzz/register' : REGISTER_URL;
  } catch {
    return REGISTER_URL;
  }
}

export function reproCommand(givenDir: string, adapter: Adapter, start: FailingStart, instant: number): string {
  const dir = realpathSync(givenDir);
  const { program, args, env } = adapter.command({ dir, only: start.result });
  const clock: Record<string, string> =
    program === undefined
      ? { NODE_OPTIONS: [`--import ${registerSpecifier(dir)}`, env.NODE_OPTIONS].filter(Boolean).join(' ') }
      : { PYTHONPATH: [PYTHON_CLOCK_DIR, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter) };
  const variables: Record<string, string> = {
    ...env,
    CI: '1',
    TZ: start.scenario.zone,
    TZFUZZ_NOW: localIso(instant, start.scenario.zone),
    ...(start.scenario.tick ? {} : { TZFUZZ_TICK: '0' }),
    ...clock,
  };
  const relative = (word: string) => (path.isAbsolute(word) ? path.relative(dir, word) : word);
  const assignments = Object.entries(variables).map(([name, value]) => `${name}=${shellQuote(value)}`);
  return ['cd', shellQuote(dir), '&&', ...assignments, ...[program ?? 'node', ...args].map(relative).map(shellQuote)].join(' ');
}

export type ShrunkFailure =
  | {
      outcome: 'shrunk';
      test: TestResult;
      start: Scenario;
      window: FailingWindow;
      zones?: ZoneSearch;
      zonesSkipped?: string;
      repro: string;
      runs: number;
      stopped?: Stopped;
    }
  | { outcome: 'not shrunk'; test: TestResult; reason: string };

export interface ShrinkProgress {
  done: number;
  total: number;
  test: TestResult;
}

export interface ShrinkOptions extends RunnerOptions {
  year: number;
  concurrency?: number;
  maxFailures?: number;
  onProgress?: (progress: ShrinkProgress) => void;
}

async function shrinkOne(failure: Failure, options: ShrinkOptions): Promise<ShrunkFailure> {
  const start = failure.scenariosInOrder.find((scenario) => scenario.confirmation === 'confirmed');
  if (!start) return { outcome: 'not shrunk', test: failure.test, reason: 'never reproduced alone' };
  const runner = failureRunner(start, options);
  const windowSearch = await findWindow(start, { ...options, runner });
  const zoneSearch = start.zoneOverridden ? undefined : await findZones(start, { ...options, runner });
  const stopped = windowSearch.stopped ?? zoneSearch?.stopped;
  return {
    outcome: 'shrunk',
    test: failure.test,
    start: start.scenario,
    window: windowSearch.window,
    ...(zoneSearch ? { zones: zoneSearch } : { zonesSkipped: 'the project sets TZ itself' }),
    repro: reproCommand(options.dir, options.adapter, start, windowSearch.window.firstFailingInstant ?? start.scenario.instant),
    runs: runner.state.runs,
    ...(stopped ? { stopped } : {}),
  };
}

export async function shrink(failures: readonly Failure[], options: ShrinkOptions): Promise<ShrunkFailure[]> {
  const { concurrency = 2, maxFailures = 10, onProgress } = options;
  let done = 0;
  return pool(failures, concurrency, async (failure, index) => {
    const shrunk: ShrunkFailure =
      index < maxFailures ? await shrinkOne(failure, options) : { outcome: 'not shrunk', test: failure.test, reason: 'over the limit' };
    onProgress?.({ done: ++done, total: failures.length, test: failure.test });
    return shrunk;
  });
}
