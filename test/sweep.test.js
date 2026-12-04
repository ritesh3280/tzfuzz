import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { sweep } from '../dist/sweep.js';
import { nodeTestAdapter } from '../dist/adapters/node-test.js';
import { buildScenarios } from '../dist/scenarios.js';

const SWEEP_DIR = fileURLToPath(new URL('./fixtures/node-sweep', import.meta.url));
// Local 00:30 in each: Tokyo and Kolkata are still on the previous day in UTC, UTC isn't.
const SCENARIOS = buildScenarios({ zones: ['UTC', 'Asia/Tokyo', 'Asia/Kolkata'], categories: ['early'], year: 2026 });

// The fixture keeps "has this already failed once?" state in a folder, fresh for each sweep. The
// baseline runs in this process's TZ at the real time, so pin TZ to UTC: on a machine ahead of
// UTC at night, the Dandy check would already fail in the baseline and be excluded.
async function sweepFixture(options = {}) {
  const originalTZ = process.env.TZ;
  process.env.SWEEP_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'tzfuzz-sweep-state-'));
  process.env.TZ = 'UTC';
  try {
    return await sweep(SWEEP_DIR, nodeTestAdapter, SCENARIOS, { year: 2026, ...options });
  } finally {
    delete process.env.SWEEP_STATE_DIR;
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
  }
}

const summary = (result) => ({
  excluded: result.baseline.excluded.map((e) => [e.reason, e.test.id, e.passedIn?.map((p) => p.id) ?? null]),
  failures: result.failuresByTestId.flatMap((f) => f.scenariosInOrder.map((s) => [f.test.id, s.scenario.id, s.confirmation])),
  unmatched: result.unmatched.map((u) => [u.scenario.id, u.test.id]),
  errors: result.errors.map((e) => e.scenario.id),
});

test('sweep: each kind of test lands where it belongs', async () => {
  const result = await sweepFixture();
  assert.equal(result.baseline.comparable, 4);
  assert.deepEqual(summary(result), {
    excluded: [
      ['failed', 'test/cases.test.js > always fails', []],
      // Passes normally, but the Date proxy's source text isn't "function Date()".
      ["fails under tzfuzz's clock", 'test/cases.test.js > checks the source text of Date', []],
      ['flaky', 'test/cases.test.js > flaky in the baseline', null],
    ],
    failures: [
      ['test/cases.test.js > fails once in Kolkata', 'Asia/Kolkata@early', "didn't reproduce alone"],
      ['test/cases.test.js > today in UTC is today locally', 'Asia/Tokyo@early', 'confirmed'],
      ['test/cases.test.js > today in UTC is today locally', 'Asia/Kolkata@early', 'confirmed'],
      ['test/tokyo-crash.test.js > (file)', 'Asia/Tokyo@early', 'confirmed'], // crashes at import, only in Tokyo
    ],
    // The name contains the fake date, so it can't be matched to the baseline.
    unmatched: SCENARIOS.map((s) => [s.id, 'test/cases.test.js > works on Mon Jun 15 2026']),
    errors: [],
  });
  assert.ok(result.failuresByTestId.every((f) => !f.failsAtRealTime && f.scenariosInOrder.every((s) => !s.zoneOverridden && s.confirmError === undefined)));
  assert.match(result.failuresByTestId[1].scenariosInOrder[0].result.message, /Expected values to be strictly equal/);
  assert.deepEqual(result.baseline.failsAtRealTime, []);
  // TZ is UTC here, so local noon and UTC noon are the same.
  assert.equal(result.stats.controlInstant, Date.UTC(2026, 5, 15, 12));
  assert.equal(result.stats.confirmations, 4);
  assert.equal(result.stats.runs, 2 + 1 + SCENARIOS.length + 4);
  assert.equal(result.stats.scenarioTimeoutMs, 60_000); // the fixture is fast, so the minimum
  assert.deepEqual(result.environment, { node: process.version, tzdata: process.versions.tz ?? null });
});

test('sweep: the same result one run at a time and four at a time', async () => {
  const one = await sweepFixture({ concurrency: 1 });
  const four = await sweepFixture({ concurrency: 4 });
  assert.deepEqual(summary(four), summary(one));
});

// A scripted runner, so ordering, errors and timeouts can be checked exactly and quickly.
const passing = (id, extra = {}) => ({
  id: `t.js > ${id}`, file: 't.js', name: id, suites: [], title: id, kind: 'test', status: 'passed', ...extra,
});
const runResult = (scenario, tests, extra = {}) => ({
  scenario, status: 'ok', tests, exitCode: 0, durationMs: 10, output: '', warnings: [], zoneOverride: null, ...extra,
});

function scripted(byTarget, delays = {}) {
  const calls = [];
  const run = async (dir, adapter, target, options = {}) => {
    const key = target === null ? 'baseline' : target.clockOnly ? 'control' : target.id;
    calls.push({ key, options });
    await sleep(delays[key] ?? 0);
    const result = byTarget(key, target, options);
    if (!options.only || result.status !== 'ok') return result;
    const only = result.tests.find((t) => t.id === options.only.id);
    return only ? { ...result, tests: [only] } : { ...result, status: 'error', tests: [], error: `test not found in the re-run: ${options.only.id}` };
  };
  return { run, calls };
}

const [UTC, TOKYO, KOLKATA] = SCENARIOS;
// Scripted sweeps don't start Node to find the control's instant.
const NOON = Date.UTC(2026, 5, 15, 12);
const SCRIPTED = { year: 2026, control: () => NOON };

test('sweep: results are kept in scenario order however runs finish, and errors are never counted', async () => {
  const { run } = scripted(
    (key, target) => {
      if (key === TOKYO.id) return runResult(target, [], { status: 'error', error: 'it crashed' });
      if (key === KOLKATA.id) return runResult(target, [passing('a', { status: 'failed' }), passing('b', { status: 'failed' })]);
      if (key === UTC.id) return runResult(target, [passing('a'), passing('b', { status: 'failed' })]);
      return runResult(target, [passing('a'), passing('b')]);
    },
    // The first scenario finishes last.
    { [UTC.id]: 60, [TOKYO.id]: 30, [KOLKATA.id]: 0 },
  );
  const progress = [];
  const result = await sweep('/p', nodeTestAdapter, SCENARIOS, { ...SCRIPTED, concurrency: 3, run, onProgress: (p) => progress.push(p) });
  assert.deepEqual(summary(result), {
    excluded: [],
    // UTC finishes last but comes first, because it's first in the scenario list.
    failures: [['t.js > a', KOLKATA.id, 'confirmed'], ['t.js > b', UTC.id, 'confirmed'], ['t.js > b', KOLKATA.id, 'confirmed']],
    unmatched: [],
    errors: [TOKYO.id],
  });
  assert.deepEqual(result.errors[0].error, 'it crashed');
  // Progress: both baselines, the control, then each scenario as it finishes.
  assert.deepEqual(
    progress.map((p) => [p.phase, p.done, p.total]),
    [
      ['baseline', 1, 2], ['baseline', 2, 2], ['control', 1, 1],
      ['scenario', 1, 3], ['scenario', 2, 3], ['scenario', 3, 3],
      ['confirm', 1, 3], ['confirm', 2, 3], ['confirm', 3, 3],
    ],
  );
  assert.deepEqual(
    progress.filter((p) => p.phase === 'scenario').map((p) => [p.scenario.id, p.newFailures]),
    [[KOLKATA.id, 2], [TOKYO.id, 0], [UTC.id, 1]],
  );
});

test('sweep: a zone where every run errors is a zone crash, but one passing run or a single run is not', async () => {
  const scenarios = buildScenarios({ zones: ['Pacific/Pago_Pago', 'Asia/Tokyo', 'Asia/Kolkata'], categories: ['early', 'late'], year: 2026 });
  assert.deepEqual(scenarios.map((s) => s.id), ['Pacific/Pago_Pago@early', 'Pacific/Pago_Pago@late', 'Asia/Tokyo@early', 'Asia/Tokyo@late', 'Asia/Kolkata@early', 'Asia/Kolkata@late']);
  const { run } = scripted((key, target) => {
    if (key.startsWith('Pacific/Pago_Pago')) return runResult(target, [], { status: 'error', error: 'timed out after 60000 ms' });
    if (key === 'Asia/Tokyo@early') return runResult(target, [], { status: 'error', error: 'it crashed' });
    return runResult(target, [passing('a')]);
  });
  const result = await sweep('/p', nodeTestAdapter, scenarios, { ...SCRIPTED, run });
  assert.deepEqual(result.zoneCrashes, [{ zone: 'Pacific/Pago_Pago', runs: 2, error: 'timed out after 60000 ms' }]);
  assert.equal(result.errors.length, 3);
  const single = await sweep('/p', nodeTestAdapter, [scenarios[0], scenarios[2]], { ...SCRIPTED, run: scripted((key, target) => (key.startsWith('Pacific') ? runResult(target, [], { status: 'error', error: 'x' }) : runResult(target, [passing('a')]))).run });
  assert.equal(single.zoneCrashes, undefined);
});

test('sweep: why each test is excluded', async () => {
  const baselines = [
    // 'once' is only in the first run. 'clock' passes both, but fails in the control below.
    [passing('ok'), passing('broken', { status: 'failed' }), passing('flips'), passing('skip', { status: 'skipped' }), passing('once'), passing('clock')],
    [passing('ok'), passing('broken', { status: 'failed' }), passing('flips', { status: 'failed' }), passing('skip'), passing('clock')],
  ];
  let baselineRuns = 0;
  const { run } = scripted((key, target) => {
    if (key === 'baseline') return runResult(target, baselines[baselineRuns++]);
    if (key === 'control') return runResult(target, [passing('ok'), passing('clock', { status: 'failed' })]);
    return runResult(target, [passing('ok')]);
  });
  const result = await sweep('/p', nodeTestAdapter, [UTC], { ...SCRIPTED, run });
  assert.deepEqual(
    result.baseline.excluded.map((e) => [e.test.title, e.reason]),
    [['broken', 'failed'], ['clock', "fails under tzfuzz's clock"], ['flips', 'flaky'], ['once', 'flaky'], ['skip', 'skipped']],
  );
  assert.equal(result.baseline.comparable, 1); // only 'ok'
});

test('sweep: hook and file failures count unless they failed in the baseline too', async () => {
  const hook = (status) => ({ ...passing('(hook)'), kind: 'hook', id: 't.js > (hook)', status });
  const file = (status) => ({ ...passing('(file)'), kind: 'file', id: 'u.js > (file)', file: 'u.js', status });
  const { run } = scripted((key, target) => {
    if (key === 'baseline' || key === 'control') return runResult(target, [passing('a'), hook('failed')]);
    return runResult(target, [passing('a'), hook('failed'), file('failed')]);
  });
  const result = await sweep('/p', nodeTestAdapter, [TOKYO], { ...SCRIPTED, run });
  assert.deepEqual(result.failuresByTestId.map((f) => f.test.id), ['u.js > (file)']); // the hook was already failing
  assert.deepEqual(result.baseline.excluded.map((e) => [e.test.id, e.reason]), [['t.js > (hook)', 'failed']]);
});

test('sweep: a file that only fails to load under tzfuzz is excluded, with the reason kept', async () => {
  const file = { ...passing('(file)'), kind: 'file', id: 'u.js > (file)', file: 'u.js', status: 'failed' };
  const { run } = scripted((key, target) => {
    if (key === 'baseline') return runResult(target, [passing('a'), passing('b', { file: 'u.js', id: 'u.js > b' })]);
    return runResult(target, [passing('a'), file]); // the control and every scenario
  });
  const result = await sweep('/p', nodeTestAdapter, [TOKYO], { ...SCRIPTED, run });
  assert.deepEqual(result.failuresByTestId, []);
  assert.deepEqual(result.baseline.excluded.map((e) => [e.test.id, e.reason]), [['u.js > (file)', "fails under tzfuzz's clock"]]);
});

test('sweep: zone overrides from the run are kept on each new failure', async () => {
  const { run } = scripted((key, target) => {
    if (key === 'baseline' || key === 'control') return runResult(target, [passing('a'), passing('b', { file: 'b.js', id: 'b.js > b' })]);
    const failing = [passing('a', { status: 'failed' }), passing('b', { file: 'b.js', id: 'b.js > b', status: 'failed' })];
    if (key === TOKYO.id) return runResult(target, failing, { zoneOverride: { scope: 'files', files: ['b.js'] } });
    return runResult(target, failing, { zoneOverride: { scope: 'run' } });
  });
  const result = await sweep('/p', nodeTestAdapter, [TOKYO, KOLKATA], { ...SCRIPTED, run });
  assert.deepEqual(
    result.failuresByTestId.flatMap((f) => f.scenariosInOrder.map((s) => [f.test.id, s.scenario.id, s.zoneOverridden])),
    [['b.js > b', TOKYO.id, true], ['b.js > b', KOLKATA.id, true], ['t.js > a', TOKYO.id, false], ['t.js > a', KOLKATA.id, true]],
  );
});

test('sweep: the scenario timeout follows the slower baseline, with a 60 s minimum', async () => {
  for (const [baselineMs, want] of [[10, 60_000], [30_000, 150_000]]) {
    const { run, calls } = scripted((key, target) => runResult(target, [passing('a')], { durationMs: key === 'baseline' ? baselineMs : 10 }));
    const result = await sweep('/p', nodeTestAdapter, [UTC, TOKYO], { ...SCRIPTED, run });
    assert.equal(result.stats.scenarioTimeoutMs, want);
    assert.deepEqual(calls.filter((c) => c.key !== 'baseline' && c.key !== 'control').map((c) => c.options.timeoutMs), [want, want]);
  }
});

test('sweep: throws when the baseline, the control or every scenario cannot run', async () => {
  const failing = (which) =>
    scripted((key, target) => (which(key) ? runResult(target, [], { status: 'error', error: 'boom' }) : runResult(target, [passing('a')]))).run;
  await assert.rejects(sweep('/p', nodeTestAdapter, [UTC], { ...SCRIPTED, run: failing((k) => k === 'baseline') }), /didn't run normally \(without tzfuzz\): boom/);
  await assert.rejects(sweep('/p', nodeTestAdapter, [UTC], { ...SCRIPTED, run: failing((k) => k === 'control') }), /can't run with tzfuzz's clock at all: boom/);
  await assert.rejects(sweep('/p', nodeTestAdapter, [UTC, TOKYO], { ...SCRIPTED, run: failing((k) => k !== 'baseline' && k !== 'control') }), /every scenario run failed/);
});

test('sweep: bad options throw', async () => {
  const { run } = scripted((key, target) => runResult(target, [passing('a')]));
  await assert.rejects(sweep('/p', nodeTestAdapter, [], { ...SCRIPTED, run }), RangeError);
  await assert.rejects(sweep('/p', nodeTestAdapter, [UTC]), /year must be a whole number/);
  await assert.rejects(sweep('/p', nodeTestAdapter, [UTC], { run, control: () => NOON }), /year must be a whole number/);
  for (const concurrency of [0, 1.5, -1]) {
    await assert.rejects(sweep('/p', nodeTestAdapter, [UTC], { ...SCRIPTED, run, concurrency }), RangeError, String(concurrency));
  }
});

test('sweep: the control runs at the instant control() gives for the year', async () => {
  const { run, calls } = scripted((key, target) => runResult(target, [passing('a')]));
  const asked = [];
  const at = (dir, adapter, year) => (asked.push([dir, adapter.name, year]), 1234);
  const result = await sweep('/p', nodeTestAdapter, [UTC], { year: 2031, run, control: at });
  assert.deepEqual(asked, [['/p', 'node:test', 2031]]);
  assert.equal(result.stats.controlInstant, 1234);
  const control = calls.find((c) => c.key === 'control');
  assert.ok(control);
  assert.equal(result.stats.runs, 4);
});

// The baselines fail a test at the real time (say, 8pm in Tokyo); the control at midday passes it.
function timeOfDay(controls) {
  let controlRuns = 0;
  return scripted((key, target) => {
    if (key === 'baseline') return runResult(target, [passing('ok'), passing('dandy', { status: 'failed' })]);
    if (key === 'control') return controls[controlRuns++](target);
    return runResult(target, [passing('ok'), passing('dandy', { status: key === TOKYO.id ? 'failed' : 'passed' })]);
  });
}
const controlWith = (dandy) => (target) =>
  dandy === 'error' ? runResult(target, [], { status: 'error', error: 'boom' }) : runResult(target, [passing('ok'), passing('dandy', { status: dandy })]);

test('sweep: a test failing only at the real time is compared against the control, and marked', async () => {
  const { run, calls } = timeOfDay([controlWith('passed'), controlWith('passed')]);
  const progress = [];
  const result = await sweep('/p', nodeTestAdapter, [UTC, TOKYO], { ...SCRIPTED, run, onProgress: (p) => progress.push(p) });
  assert.deepEqual(result.baseline.failsAtRealTime.map((t) => t.id), ['t.js > dandy']);
  assert.deepEqual(result.baseline.excluded, []);
  assert.equal(result.baseline.comparable, 2);
  assert.deepEqual(result.failuresByTestId.map((f) => [f.test.id, f.failsAtRealTime, f.scenariosInOrder.map((x) => x.scenario.id)]), [['t.js > dandy', true, [TOKYO.id]]]);
  assert.equal(calls.filter((c) => c.key === 'control').length, 2);
  assert.equal(result.stats.runs, 7);
  assert.deepEqual(progress.filter((p) => p.phase === 'control').map((p) => [p.done, p.total]), [[1, 1], [2, 2]]);
});

test('sweep: a test failing at the real time is "failed" unless it passes both control runs', async () => {
  for (const controls of [
    [controlWith('failed')], // fails everywhere: really broken, and no second control run
    [controlWith('passed'), controlWith('failed')], // passed only once: maybe flaky
    [controlWith('passed'), controlWith('error')], // the second control didn't run
  ]) {
    const { run, calls } = timeOfDay(controls);
    const result = await sweep('/p', nodeTestAdapter, [UTC, TOKYO], { ...SCRIPTED, run });
    assert.deepEqual(result.baseline.excluded.map((e) => [e.test.id, e.reason]), [['t.js > dandy', 'failed']]);
    assert.deepEqual(result.baseline.failsAtRealTime, []);
    assert.deepEqual(result.failuresByTestId, []);
    assert.equal(calls.filter((c) => c.key === 'control').length, controls.length);
  }
});

test('sweep: only the real baselines decide whether a failing test is unmatched', async () => {
  // A dated name: in the control (June 15) it matches the scenarios' name, not the baseline's.
  const { run } = scripted((key, target) => {
    if (key === 'baseline') return runResult(target, [passing('ok'), passing('on Nov 30')]);
    if (key === 'control') return runResult(target, [passing('ok'), passing('on Jun 15', { status: 'failed' })]);
    return runResult(target, [passing('ok'), passing('on Jun 15', { status: 'failed' })]);
  });
  const result = await sweep('/p', nodeTestAdapter, [TOKYO], { ...SCRIPTED, run });
  assert.deepEqual(result.unmatched.map((u) => u.test.id), ['t.js > on Jun 15']);
  assert.deepEqual(result.failuresByTestId, []);
});

const FIVE = buildScenarios({ zones: ['UTC', 'Asia/Tokyo', 'Asia/Kolkata', 'Europe/Paris', 'America/New_York'], categories: ['early'], year: 2026 });

test('sweep: each test gets at most 3 re-runs, for its first failing scenarios in scenario order', async () => {
  const { run, calls } = scripted(
    (key, target) => {
      if (key === 'baseline' || key === 'control') return runResult(target, [passing('x'), passing('y')]);
      return runResult(target, [passing('x', { status: 'failed' }), passing('y', { status: key === FIVE[4].id ? 'failed' : 'passed' })]);
    },
    Object.fromEntries(FIVE.map((s, i) => [s.id, (FIVE.length - i) * 10])),
  );
  const result = await sweep('/p', nodeTestAdapter, FIVE, { ...SCRIPTED, concurrency: 5, run });
  assert.deepEqual(summary(result).failures, [
    ...FIVE.map((s, i) => ['t.js > x', s.id, i < 3 ? 'confirmed' : 'not re-checked']),
    ['t.js > y', FIVE[4].id, 'confirmed'],
  ]);
  const reruns = calls.filter((c) => c.options.only);
  assert.deepEqual(reruns.map((c) => [c.key, c.options.only.id]).sort(), [
    [FIVE[0].id, 't.js > x'], [FIVE[1].id, 't.js > x'], [FIVE[2].id, 't.js > x'], [FIVE[4].id, 't.js > y'],
  ].sort());
  assert.ok(reruns.every((c) => c.options.timeoutMs === result.stats.scenarioTimeoutMs));
  assert.equal(result.stats.confirmations, 4);
  assert.equal(result.stats.runs, 3 + 5 + 4);
});

test('sweep: what each re-run outcome is labelled', async () => {
  const outcomes = { again: 'failed', alone: 'passed', skips: 'skipped' };
  const { run } = scripted((key, target, options) => {
    const all = ['again', 'alone', 'skips', 'crash', 'gone'];
    if (key === 'baseline' || key === 'control') return runResult(target, all.map((t) => passing(t)));
    if (!options.only) return runResult(target, all.map((t) => passing(t, { status: 'failed', message: `${t} broke` })));
    const name = options.only.title;
    if (name === 'crash') return runResult(target, [], { status: 'error', error: 'timed out after 60000 ms' });
    if (name === 'gone') return runResult(target, [passing('again')]);
    return runResult(target, [passing(name, { status: outcomes[name] })]);
  });
  const progress = [];
  const result = await sweep('/p', nodeTestAdapter, [TOKYO], { ...SCRIPTED, run, onProgress: (p) => progress.push(p) });
  assert.deepEqual(
    result.failuresByTestId.map((f) => [f.test.title, f.scenariosInOrder[0].confirmation, f.scenariosInOrder[0].confirmError ?? null]),
    [
      ['again', 'confirmed', null],
      ['alone', "didn't reproduce alone", null],
      ['crash', 'unconfirmed', 'timed out after 60000 ms'],
      ['gone', 'unconfirmed', 'test not found in the re-run: t.js > gone'],
      ['skips', 'unconfirmed', 'the re-run reported it as skipped'],
    ],
  );
  assert.equal(result.failuresByTestId[1].scenariosInOrder[0].result.message, 'alone broke');
  const confirms = progress.filter((p) => p.phase === 'confirm');
  assert.equal(confirms.length, 5);
  assert.equal(confirms.filter((p) => p.newFailures === 1).length, 1);
});

test('sweep: passedIn lists the scenarios where an excluded failing test passed', async () => {
  const { run } = scripted((key, target) => {
    const broken = (status) => passing('broken', { status });
    const clock = (status) => passing('clock', { status });
    if (key === 'baseline') return runResult(target, [passing('ok'), broken('failed'), clock('passed'), passing('skip', { status: 'skipped' })]);
    if (key === 'control') return runResult(target, [passing('ok'), broken('failed'), clock('failed'), passing('skip')]);
    if (key === UTC.id) return runResult(target, [passing('ok'), broken('passed'), clock('passed'), passing('skip')]);
    if (key === KOLKATA.id) return runResult(target, [], { status: 'error', error: 'boom' });
    return runResult(target, [passing('ok'), broken('failed'), clock('failed'), passing('skip')]);
  });
  const result = await sweep('/p', nodeTestAdapter, SCENARIOS, { ...SCRIPTED, run });
  assert.deepEqual(summary(result).excluded, [
    ['failed', 't.js > broken', [UTC.id]],
    ["fails under tzfuzz's clock", 't.js > clock', [UTC.id]],
    ['skipped', 't.js > skip', null],
  ]);
});

test('sweep: each confirmation keeps how long its re-run took, and unchecked scenarios have none', async () => {
  const { run } = scripted((key, target, options) => {
    if (key === 'baseline' || key === 'control') return runResult(target, [passing('x')]);
    return runResult(target, [passing('x', { status: 'failed' })], { durationMs: options.only ? 234 : 10 });
  });
  const result = await sweep('/p', nodeTestAdapter, FIVE, { ...SCRIPTED, run });
  assert.deepEqual(result.failuresByTestId[0].scenariosInOrder.map((s) => s.rerunMs ?? null), [234, 234, 234, null, null]);
});

test('sweep: a test that needs a ticking clock is left out of frozen scenarios only, and other tests still fail there', async () => {
  const dir = fileURLToPath(new URL('./fixtures/node-frozen', import.meta.url));
  const scenarios = buildScenarios({ zones: ['Australia/Sydney', 'UTC'], categories: ['change-1ms-before', 'noon'], year: 2026 });
  const frozen = scenarios.filter((s) => !s.tick);
  assert.ok(frozen.length > 0 && frozen.length < scenarios.length);
  const sydneyDate = (instant) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(instant);
  const expectedDateFailures = scenarios
    .filter((s) => s.zone === 'Australia/Sydney' && sydneyDate(s.instant) !== new Date(s.instant).toISOString().slice(0, 10))
    .map((s) => s.id);
  assert.ok(frozen.every((s) => expectedDateFailures.includes(s.id)));

  const originalTZ = process.env.TZ;
  process.env.TZ = 'UTC';
  try {
    const progress = [];
    const result = await sweep(dir, nodeTestAdapter, scenarios, { year: 2026, onProgress: (p) => progress.push(p) });
    const summarized = summary(result);
    assert.deepEqual(summarized.excluded, [['fails with a frozen clock, so left out of frozen scenarios', 'test/frozen.test.js > the clock moves while waiting', null]]);
    assert.equal(result.baseline.comparable, 2);
    assert.deepEqual(result.failuresByTestId.map((f) => f.test.id), ['test/frozen.test.js > the local date is the UTC date']);
    assert.deepEqual(result.failuresByTestId[0].scenariosInOrder.map((s) => s.scenario.id), expectedDateFailures);
    assert.deepEqual(summarized.errors, []);
    assert.deepEqual(progress.filter((p) => p.phase === 'control').map((p) => [p.done, p.total, p.scenario.tick]), [[1, 2, true], [2, 2, false]]);
  } finally {
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
  }
});

test('sweep: a test already excluded is not excluded again for failing with a frozen clock', async () => {
  const withFrozen = buildScenarios({ zones: ['Australia/Sydney'], categories: ['change-1ms-before', 'noon'], year: 2026 });
  const noon = withFrozen.find((s) => s.tick);
  const { run, calls } = scripted((key, target) => {
    const frozenControl = key === 'control' && !target.tick;
    if (key === 'baseline') return runResult(target, [passing('ok'), passing('broken', { status: 'failed' }), passing('waits')]);
    return runResult(target, [passing('ok'), passing('broken', { status: 'failed' }), passing('waits', { status: frozenControl || key !== 'control' ? 'failed' : 'passed' })]);
  });
  const result = await sweep('/p', nodeTestAdapter, withFrozen, { ...SCRIPTED, run });
  assert.deepEqual(summary(result).excluded.map(([reason, id]) => [reason, id]), [
    ['failed', 't.js > broken'],
    ['fails with a frozen clock, so left out of frozen scenarios', 't.js > waits'],
  ]);
  assert.deepEqual(summary(result).failures.map(([id, scenario]) => [id, scenario]), [['t.js > waits', noon.id]]);
  assert.equal(calls.filter((c) => c.key === 'control').length, 2);
});

test('sweep: the baselines and the control never run at the same time, however high the concurrency', async () => {
  let inFlight = 0;
  let mostAtOnce = 0;
  const setupKeys = new Set(['baseline', 'control']);
  const run = async (dir, adapter, target) => {
    const key = target === null ? 'baseline' : target.clockOnly ? 'control' : target.id;
    const isSetup = setupKeys.has(key);
    if (isSetup) mostAtOnce = Math.max(mostAtOnce, ++inFlight);
    await sleep(15);
    if (isSetup) inFlight--;
    return runResult(target, [passing('ok')]);
  };
  await sweep('/p', nodeTestAdapter, SCENARIOS, { ...SCRIPTED, concurrency: 5, run });
  assert.equal(mostAtOnce, 1);
});
