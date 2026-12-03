import { performance } from 'node:perf_hooks';
import type { Adapter, TestResult } from './adapters/types.js';
import { controlInstant, runScenario, type ClockOnly, type RunResult, type RunTarget } from './runner.js';
import type { Scenario } from './scenarios.js';

/** Why a test can't be compared, and so is left out of the sweep. */
export type ExclusionReason =
  | 'failed' // failed in both baseline runs, and with tzfuzz on an ordinary day too: already broken
  | 'flaky' // passed in one baseline run and failed (or was missing) in the other
  | 'skipped' // skipped in a baseline run
  | "fails under tzfuzz's clock" // passes normally, fails with tzfuzz's clock at midday on an ordinary day in the user's zone
  | 'fails with a frozen clock, so left out of frozen scenarios';

export interface Exclusion {
  test: TestResult;
  reason: ExclusionReason;
  passedIn?: Scenario[];
}

export type Confirmation = 'confirmed' | "didn't reproduce alone" | 'unconfirmed' | 'not re-checked';

export interface FailureInScenario {
  scenario: Scenario;
  result: TestResult;
  confirmation: Confirmation;
  confirmError?: string;
  rerunMs?: number;
  zoneOverridden: boolean;
}

export interface Failure {
  test: TestResult;
  failsAtRealTime: boolean;
  scenariosInOrder: FailureInScenario[];
}

export const CONFIRMATIONS_PER_TEST = 3;

export const isConfirmed = (failure: Failure) => failure.scenariosInOrder.some((scenario) => scenario.confirmation === 'confirmed');

export function confirmedGroups(failures: readonly Failure[]): Failure[][] {
  const groups = new Map<string, Failure[]>();
  for (const failure of failures.filter(isConfirmed)) {
    const key = JSON.stringify(failure.scenariosInOrder.map((entry) => entry.scenario.id).sort());
    groups.set(key, [...(groups.get(key) ?? []), failure]);
  }
  return [...groups.values()];
}

export interface SweepProgress {
  phase: 'baseline' | 'control' | 'scenario' | 'confirm';
  /** Finished runs in this phase, and how many it has so far. */
  done: number;
  total: number;
  scenario: RunTarget;
  newFailures: number;
  error?: string;
}

export interface SweepOptions {
  /** The scenarios' year, as given to buildScenarios. The clock control runs on June 15 of it. */
  year: number;
  /** Runs at a time. Default 2: test runners already use every core, so more rarely helps. */
  concurrency?: number;
  onProgress?: (progress: SweepProgress) => void;
  /** Replaces runScenario, so tests can control what each run returns. */
  run?: typeof runScenario;
  /** Replaces controlInstant, for the same reason. */
  control?: typeof controlInstant;
}

export interface SweepResult {
  baseline: {
    /** Tests that are compared in the scenarios. */
    comparable: number;
    excluded: Exclusion[];
    /**
     * Comparable tests that failed in both real baselines but passed twice with tzfuzz at midday on an
     * ordinary day: likely failing right now because of the real time. They're compared against the
     * control, and their new failures are marked `failsAtRealTime`.
     */
    failsAtRealTime: TestResult[];
  };
  failuresByTestId: Failure[];
  /** Failing tests whose id never appeared in the baseline, such as a name with today's date in it. */
  unmatched: { scenario: Scenario; test: TestResult }[];
  /** Scenario runs that produced no usable results. Never counted as passes or failures. */
  errors: { scenario: Scenario; error: string }[];
  /** Zones with at least two scenarios where every run errored although the baseline and control ran. Absent when none. */
  zoneCrashes?: { zone: string; runs: number; error: string }[];
  stats: { runs: number; confirmations: number; durationMs: number; scenarioTimeoutMs: number; controlInstant: number };
  environment: { node: string; tzdata: string | null };
}

/** Runs `work` on every item, `concurrency` at a time, and returns results in the items' order. */
export async function pool<T, R>(items: readonly T[], concurrency: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

const MIN_SCENARIO_TIMEOUT = 60_000;
const BYID = (a: { test: TestResult }, b: { test: TestResult }) => (a.test.id < b.test.id ? -1 : a.test.id > b.test.id ? 1 : 0);

/**
 * Runs the baseline twice, a clock control (tzfuzz at midday on an ordinary day in the user's
 * own zone, see controlInstant), and then every scenario, and finds the new failures: tests that pass without tzfuzz and in
 * the control but fail in a scenario. Throws if the baseline or the control can't run at all, or if
 * every scenario errors.
 */
export async function sweep(dir: string, adapter: Adapter, scenarios: readonly Scenario[], options: SweepOptions): Promise<SweepResult> {
  const { year, concurrency = 2, onProgress, run = runScenario, control: controlAt = controlInstant } = options ?? ({} as SweepOptions);
  if (!Number.isInteger(year)) throw new RangeError(`tzfuzz: year must be a whole number, got ${year}`);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`tzfuzz: concurrency must be a whole number of at least 1, got ${concurrency}`);
  }
  if (!Array.isArray(scenarios) || scenarios.length === 0) throw new RangeError('tzfuzz: no scenarios to run');
  const started = performance.now();
  let runs = 0;

  // The control differs from the scenarios only in the zone and the time of day, and from the
  // baseline only in tzfuzz being present and the date. A test that fails there would fail in every
  // scenario for reasons that have nothing to do with zones. A fixed instant, not the real time,
  // keeps the result the same whenever tzfuzz runs.
  const controlTarget: ClockOnly = { clockOnly: true, instant: controlAt(dir, adapter, year), tick: true };
  const counts = { baseline: 0, control: 0 };
  const hasFrozenScenarios = scenarios.some((scenario) => !scenario.tick);
  const totals = { baseline: 2, control: hasFrozenScenarios ? 2 : 1 };
  const setupRun = async (target: RunTarget, runOptions?: { timeoutMs: number }): Promise<RunResult> => {
    const result = await run(dir, adapter, target, runOptions);
    runs++;
    const phase = target === null ? 'baseline' : 'control';
    onProgress?.({ phase, done: ++counts[phase], total: totals[phase], scenario: target, newFailures: 0, error: result.error });
    return result;
  };
  const first = await setupRun(null);
  const second = await setupRun(null);
  const control = await setupRun(controlTarget);
  for (const result of [first, second]) {
    if (result.status === 'error') throw new Error(`tzfuzz: the project's tests didn't run normally (without tzfuzz): ${result.error}`);
  }
  if (control.status === 'error') throw new Error(`tzfuzz: the project's tests can't run with tzfuzz's clock at all: ${control.error}`);

  // Which tests can be compared.
  const statusIn = (result: RunResult) => new Map(result.tests.map((t) => [t.id, t.status]));
  const [inFirst, inSecond, inControl] = [statusIn(first), statusIn(second), statusIn(control)];
  const comparable = new Set<string>();
  const excluded: Exclusion[] = [];
  // Failed in both real baselines but passed the control: check with a second control run.
  const atRealTime: TestResult[] = [];
  const seen = new Set<string>();
  for (const test of [...first.tests, ...second.tests, ...control.tests]) {
    if (seen.has(test.id)) continue;
    seen.add(test.id);
    const [a, b, c] = [inFirst.get(test.id), inSecond.get(test.id), inControl.get(test.id)];
    let reason: ExclusionReason | undefined;
    if (test.kind !== 'test') {
      // A hook or file result only exists when it failed. Record where, so it never vanishes silently.
      if (a === 'failed' && b === 'failed') reason = 'failed';
      else if (a === 'failed' || b === 'failed') reason = 'flaky';
      else if (c === 'failed') reason = "fails under tzfuzz's clock";
    } else if (a === undefined && b === undefined) {
      continue; // only in the control, e.g. a name with the date in it: nothing to compare
    } else if (a === 'failed' && b === 'failed') {
      if (c === 'passed') atRealTime.push(test);
      else reason = 'failed';
    } else if (a !== b && (a === 'failed' || b === 'failed' || a === undefined || b === undefined)) reason = 'flaky';
    else if (a === 'skipped' || b === 'skipped') reason = 'skipped';
    else if (c === 'failed') reason = "fails under tzfuzz's clock";
    if (reason) excluded.push({ test, reason });
    else if (test.kind === 'test' && !atRealTime.includes(test)) comparable.add(test.id);
  }

  // One passing control run is thin evidence for a test that failed twice: a 50/50 flaky test does
  // that one time in eight. So only a test that passes a second control run too is compared.
  const failsAtRealTime: TestResult[] = [];
  let secondControl: RunResult | undefined;
  if (atRealTime.length > 0) {
    totals.control++;
    secondControl = await setupRun(controlTarget);
    const again = secondControl.status === 'ok' ? statusIn(secondControl) : new Map();
    for (const test of atRealTime) {
      if (again.get(test.id) === 'passed') {
        failsAtRealTime.push(test);
        comparable.add(test.id);
      } else excluded.push({ test, reason: 'failed' });
    }
  }
  if (comparable.size === 0) {
    const example = excluded[0] ? `: ${excluded[0].test.id}, ${excluded[0].reason}` : '';
    throw new Error(`tzfuzz: no tests could be compared, so nothing was checked (${excluded.length} excluded${example})`);
  }
  const realTime = new Set(failsAtRealTime.map((t) => t.id));

  // Hook and file results don't appear in a passing run, so they count unless they failed somewhere.
  const failedSomewhere = new Set<string>();
  for (const result of [first, second, control, secondControl]) {
    for (const t of result?.tests ?? []) if (t.status === 'failed') failedSomewhere.add(t.id);
  }
  // Only ids from the real baselines: a dated name in the control matches the scenarios' dates, but
  // there's still nothing to compare it with.
  const known = new Set([...inFirst.keys(), ...inSecond.keys()]);

  // Each scenario gets enough time for a slow suite, but a hang (say, polling code under a frozen
  // clock) costs about a minute, not the runner's 10-minute default.
  const scenarioTimeoutMs = Math.max(MIN_SCENARIO_TIMEOUT, 5 * Math.max(first.durationMs, second.durationMs));
  const isCompared = (test: TestResult) => (test.kind === 'test' ? comparable.has(test.id) : !failedSomewhere.has(test.id));

  const needsTickingClock = new Set<string>();
  if (hasFrozenScenarios) {
    const frozen = await setupRun({ ...controlTarget, tick: false }, { timeoutMs: scenarioTimeoutMs });
    for (const test of frozen.tests) {
      if (test.status !== 'failed' || !isCompared(test)) continue;
      needsTickingClock.add(test.id);
      excluded.push({ test, reason: 'fails with a frozen clock, so left out of frozen scenarios' });
    }
  }
  let finished = 0;
  const newFailures: Omit<FailureInScenario, 'confirmation'>[][] = [];
  const unmatched: SweepResult['unmatched'] = [];
  const errors: SweepResult['errors'] = [];

  function classify(result: RunResult, scenario: Scenario): Omit<FailureInScenario, 'confirmation'>[] {
    const found: Omit<FailureInScenario, 'confirmation'>[] = [];
    for (const test of result.tests) {
      if (test.status !== 'failed' || (!scenario.tick && needsTickingClock.has(test.id))) continue;
      if (isCompared(test)) {
        found.push({ scenario, result: test, zoneOverridden: zoneOverridden(result, test) });
      } else if (test.kind === 'test' && !known.has(test.id)) unmatched.push({ scenario, test });
    }
    // node:test runs files in parallel, so a run reports them in no fixed order.
    return found.sort((a, b) => BYID({ test: a.result }, { test: b.result }));
  }

  const results = await pool(scenarios, concurrency, async (scenario, index) => {
    const result = await run(dir, adapter, scenario, { timeoutMs: scenarioTimeoutMs });
    runs++;
    const found = result.status === 'ok' ? classify(result, scenario) : [];
    newFailures[index] = found;
    onProgress?.({ phase: 'scenario', done: ++finished, total: scenarios.length, scenario, newFailures: found.length, error: result.error });
    return result;
  });

  results.forEach((result, index) => {
    if (result.status === 'error') errors.push({ scenario: scenarios[index], error: result.error ?? 'unknown error' });
  });
  const zoneCrashes = [...new Set(scenarios.map((scenario) => scenario.zone))].flatMap((zone) => {
    const failed = errors.filter((entry) => entry.scenario.zone === zone);
    const runs = scenarios.filter((scenario) => scenario.zone === zone).length;
    return runs >= 2 && failed.length === runs ? [{ zone, runs, error: failed[0].error }] : [];
  });
  if (errors.length === scenarios.length) {
    throw new Error(`tzfuzz: every scenario run failed to produce results, for example: ${errors[0].error}`);
  }
  for (const exclusion of excluded) {
    if (exclusion.reason !== 'failed' && exclusion.reason !== "fails under tzfuzz's clock") continue;
    exclusion.passedIn = scenarios.filter((_, i) => results[i].tests.some((t) => t.id === exclusion.test.id && t.status === 'passed'));
  }

  const byTest = new Map<string, Omit<FailureInScenario, 'confirmation'>[]>();
  for (const found of newFailures.flat()) byTest.set(found.result.id, [...(byTest.get(found.result.id) ?? []), found]);

  const jobs = [...byTest.values()].flatMap((found) => found.slice(0, CONFIRMATIONS_PER_TEST));
  let confirmed = 0;
  const confirmations = new Map(
    (await pool(jobs, concurrency, async (job) => {
      const again = await run(dir, adapter, job.scenario, { timeoutMs: scenarioTimeoutMs, only: job.result });
      runs++;
      const outcome = confirmationOf(again);
      onProgress?.({ phase: 'confirm', done: ++confirmed, total: jobs.length, scenario: job.scenario, newFailures: outcome.confirmation === 'confirmed' ? 1 : 0, error: again.error });
      return [job, outcome] as const;
    })),
  );
  const failuresByTestId: Failure[] = [...byTest.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, found]) => ({
      test: found[0].result,
      failsAtRealTime: realTime.has(id),
      scenariosInOrder: found.map((f) => ({ ...f, ...(confirmations.get(f) ?? { confirmation: 'not re-checked' as const }) })),
    }));

  // Unmatched results were collected as runs finished; put them in scenario order.
  const order = new Map(scenarios.map((s, i) => [s, i]));
  unmatched.sort((a, b) => (order.get(a.scenario) ?? 0) - (order.get(b.scenario) ?? 0) || BYID(a, b));

  return {
    baseline: {
      comparable: comparable.size,
      excluded: excluded.sort(BYID),
      failsAtRealTime: failsAtRealTime.sort((a, b) => BYID({ test: a }, { test: b })),
    },
    failuresByTestId,
    unmatched,
    errors,
    ...(zoneCrashes.length ? { zoneCrashes } : {}),
    stats: { runs, confirmations: jobs.length, durationMs: Math.round(performance.now() - started), scenarioTimeoutMs, controlInstant: controlTarget.instant },
    environment: { node: process.version, tzdata: process.versions.tz ?? null },
  };
}

function confirmationOf(again: RunResult): Pick<FailureInScenario, 'confirmation' | 'confirmError' | 'rerunMs'> {
  const rerunMs = again.durationMs;
  if (again.status === 'error') return { confirmation: 'unconfirmed', confirmError: again.error ?? 'unknown error', rerunMs };
  const status = again.tests[0]?.status;
  if (status === 'failed') return { confirmation: 'confirmed', rerunMs };
  if (status === 'passed') return { confirmation: "didn't reproduce alone", rerunMs };
  return { confirmation: 'unconfirmed', confirmError: `the re-run reported it as ${status}`, rerunMs };
}

function zoneOverridden(result: RunResult, test: TestResult): boolean {
  const override = result.zoneOverride;
  return override !== null && (override.scope === 'run' || override.files.includes(test.file));
}
