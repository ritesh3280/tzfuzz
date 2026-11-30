import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { findWindow, runTimeoutMs } from '../dist/shrink.js';
import { runScenario } from '../dist/runner.js';
import { nodeTestAdapter } from '../dist/adapters/node-test.js';
import { buildScenarios } from '../dist/scenarios.js';

const SHRINK_DIR = fileURLToPath(new URL('./fixtures/node-shrink', import.meta.url));
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const partsFormatters = new Map();
function localParts(instant, zone) {
  if (!partsFormatters.has(zone)) {
    partsFormatters.set(zone, new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', timeZoneName: 'longOffset',
    }));
  }
  const parts = Object.fromEntries(partsFormatters.get(zone).formatToParts(instant).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, month: Number(parts.month), offset: parts.timeZoneName };
}

const utcDate = (instant) => {
  const d = new Date(instant);
  return `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}`;
};

const ORACLES = {
  'today in UTC is today locally': (zone) => (instant) => localParts(instant, zone).date !== utcDate(instant),
  'it is not November': (zone) => (instant) => localParts(instant, zone).month === 11,
  'today is 24 hours long': (zone) => {
    const offsetsByDate = new Map();
    return (instant) => {
      const { date } = localParts(instant, zone);
      if (!offsetsByDate.has(date)) {
        const offsets = new Set();
        for (let t = instant - 2 * DAY; t <= instant + 2 * DAY; t += 15 * MINUTE) {
          if (localParts(t, zone).date === date) offsets.add(localParts(t, zone).offset);
        }
        offsetsByDate.set(date, offsets.size > 1);
      }
      return offsetsByDate.get(date);
    };
  },
};

function oracleWindow(title, zone, failingInstant) {
  const fails = ORACLES[title](zone);
  const onGrid = Math.floor(failingInstant / MINUTE) * MINUTE;
  let start = onGrid;
  while (fails(start - MINUTE)) start -= MINUTE;
  let end = onGrid + MINUTE;
  while (fails(end)) end += MINUTE;
  return { start, end };
}

const scenarioIn = (zone, category, pick = (all) => all[0]) => pick(buildScenarios({ zones: [zone], categories: [category], year: 2026 }));

async function failingStart(scenario, title) {
  const full = await runScenario(SHRINK_DIR, nodeTestAdapter, scenario);
  const result = full.tests.find((t) => t.title === title);
  assert.equal(result?.status, 'failed', `${title} should fail at ${scenario.id}`);
  return { scenario, result, rerunMs: 300 };
}

const local = (instant, zone) => new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'short' }).format(instant);

for (const [label, zone, category, title, expected, pick] of [
  ['the Shanghai date check', 'Asia/Shanghai', 'early', 'today in UTC is today locally', ['2026-06-15 00:00', '2026-06-15 08:00']],
  ['the Kiritimati date check, searched from noon', 'Pacific/Kiritimati', 'noon', 'today in UTC is today locally', ['2026-06-15 00:00', '2026-06-15 14:00']],
  ['New York’s fall-back day', 'America/New_York', 'change-at', 'today is 24 hours long', ['2026-11-01 00:00', '2026-11-02 00:00'], (all) => all.at(-1)],
  ['all of November in New York', 'America/New_York', 'change-at', 'it is not November', ['2026-11-01 00:00', '2026-12-01 00:00'], (all) => all.at(-1)],
]) {
  test(`findWindow: ${label}, to the minute, as an Intl oracle computes it`, async () => {
    const scenario = scenarioIn(zone, category, pick);
    const { window, runs, stopped } = await findWindow(await failingStart(scenario, title), { dir: SHRINK_DIR, adapter: nodeTestAdapter });
    const oracle = oracleWindow(title, zone, scenario.instant);
    assert.equal(stopped, undefined);
    assert.equal(window.kind, 'time-dependent');
    assert.equal(window.firstFailingInstant, oracle.start);
    assert.equal(window.firstPassingInstantAfter, oracle.end);
    assert.deepEqual([local(window.firstFailingInstant, zone), local(window.firstPassingInstantAfter, zone)], expected);
    assert.equal(window.underAMinute, false);
    assert.equal(window.edgePrecision, 'minute');
    assert.ok(runs <= 40, `${runs} runs`);
  });
}

test('findWindow: a test failing at every time checked in Kolkata is zone-only', async () => {
  const scenario = scenarioIn('Asia/Kolkata', 'early');
  const { window, runs, stopped } = await findWindow(await failingStart(scenario, 'the offset from UTC is a whole number of hours'), { dir: SHRINK_DIR, adapter: nodeTestAdapter });
  assert.equal(stopped, undefined);
  assert.deepEqual([window.kind, window.firstFailingInstant, window.firstPassingInstantAfter], ['zone-only', null, null]);
  assert.equal(runs, 18);
});

const F = Date.UTC(2026, 5, 15, 12, 0);
const TOKYO_NOON = { ...scenarioIn('Asia/Tokyo', 'noon'), instant: F };
const RESULT = { id: 't.js > x', file: 't.js', name: 'x', suites: [], title: 'x', kind: 'test', status: 'failed' };

function scripted(fails, { durationMs = () => 100, outcome } = {}) {
  const calls = [];
  const run = async (dir, adapter, scenario, options) => {
    calls.push({ instant: scenario.instant, zone: scenario.zone, tick: scenario.tick, ...options });
    const special = outcome?.(scenario.instant);
    if (special === 'error') return { scenario, status: 'error', tests: [], error: 'timed out after 10000 ms', durationMs: 10_000 };
    const status = special ?? (fails(scenario.instant) ? 'failed' : 'passed');
    return { scenario, status: 'ok', tests: [{ ...RESULT, status }], durationMs: durationMs(scenario.instant) };
  };
  return { run, calls };
}

const search = (fails, extra = {}, scriptOptions) => {
  const { run, calls } = scripted(fails, scriptOptions);
  return findWindow({ scenario: TOKYO_NOON, result: RESULT, rerunMs: extra.rerunMs ?? 300 }, { dir: '/p', adapter: nodeTestAdapter, run, ...extra }).then((found) => ({ ...found, calls }));
};

test('findWindow: probes each side by 1, 3, 6, 12 and 24 hours, stopping at the first pass', async () => {
  const { window, calls } = await search((t) => t >= F - 2 * HOUR && t < F + 4 * HOUR);
  assert.deepEqual(calls.slice(0, 5).map((c) => (c.instant - F) / HOUR), [-1, -3, 1, 3, 6]);
  assert.deepEqual([window.firstFailingInstant, window.firstPassingInstantAfter], [F - 2 * HOUR, F + 4 * HOUR]);
  assert.ok(calls.every((c) => c.zone === 'Asia/Tokyo' && c.tick === true && c.only === RESULT));
});

test('findWindow: when one side never passes, tries the other side’s passing time a day away', async () => {
  const dailyFrom0To14Utc = (t) => new Date(t).getUTCHours() < 14;
  const { window, calls } = await search(dailyFrom0To14Utc);
  assert.ok(calls.some((c) => c.instant === F + 3 * HOUR - DAY));
  assert.deepEqual([window.firstFailingInstant, window.firstPassingInstantAfter], [Date.UTC(2026, 5, 15, 0), Date.UTC(2026, 5, 15, 14)]);
});

test('findWindow: probes 3, 14, 60 and 180 days away when the hours all fail', async () => {
  const novemberUtc = (t) => new Date(t).getUTCMonth() === 10;
  const start = { ...TOKYO_NOON, instant: Date.UTC(2026, 10, 10, 12) };
  const { run } = scripted(novemberUtc);
  const { window } = await findWindow({ scenario: start, result: RESULT, rerunMs: 300 }, { dir: '/p', adapter: nodeTestAdapter, run });
  assert.deepEqual([window.firstFailingInstant, window.firstPassingInstantAfter], [Date.UTC(2026, 10, 1), Date.UTC(2026, 11, 1)]);
});

test('findWindow: zone-only only when no probe passes on either side', async () => {
  const always = await search(() => true);
  assert.deepEqual([always.window.kind, always.runs, always.stopped], ['zone-only', 18, undefined]);
  const neverEnds = await search((t) => t < F + 2 * HOUR);
  assert.deepEqual([neverEnds.window.kind, neverEnds.window.firstFailingInstant, neverEnds.window.firstPassingInstantAfter], ['time-dependent', null, F + 2 * HOUR]);
  const neverStarted = await search((t) => t > F - 5 * HOUR);
  assert.deepEqual([neverStarted.window.kind, neverStarted.window.firstFailingInstant, neverStarted.window.firstPassingInstantAfter], ['time-dependent', F - 5 * HOUR + MINUTE, null]);
});

test('findWindow: edges land on whole minutes, and a sub-minute window is flagged', async () => {
  const odd = F - 2 * HOUR - 42_655;
  const { window } = await search((t) => t >= odd && t < F + 3 * HOUR + 30_000);
  assert.deepEqual([window.firstFailingInstant, window.firstPassingInstantAfter], [F - 2 * HOUR, F + 3 * HOUR + MINUTE]);
  assert.equal(window.underAMinute, false);
  const exact = Date.UTC(2026, 5, 15, 1, 59, 59, 999);
  const { run } = scripted((t) => t === exact);
  const tiny = await findWindow({ scenario: { ...TOKYO_NOON, instant: exact, tick: false }, result: RESULT, rerunMs: 300 }, { dir: '/p', adapter: nodeTestAdapter, run });
  assert.deepEqual([tiny.window.firstFailingInstant, tiny.window.firstPassingInstantAfter, tiny.window.underAMinute, tiny.window.tick], [exact, Date.UTC(2026, 5, 15, 2, 0), true, false]);
});

test('findWindow: a run slower than 30 s makes the edges coarse', async () => {
  const fast = await search((t) => t >= F - 2 * HOUR && t < F + 4 * HOUR);
  assert.equal(fast.window.edgePrecision, 'minute');
  const slow = await search((t) => t >= F - 2 * HOUR && t < F + 4 * HOUR, {}, { durationMs: (t) => (t === F - HOUR ? 30_001 : 100) });
  assert.equal(slow.window.edgePrecision, 'coarse');
});

test('findWindow: stops at the run budget or the time cap, keeping what it found', async () => {
  const budget = await search(() => true, { runsPerFailure: 4 });
  assert.deepEqual([budget.runs, budget.window.kind, budget.stopped], [4, 'unknown', { step: 'window', reason: 'used all 4 runs' }]);
  const partly = await search((t) => t >= F - 2 * HOUR && t < F + 4 * HOUR, { runsPerFailure: 13 });
  assert.equal(partly.runs, 13);
  assert.equal(partly.window.kind, 'time-dependent');
  assert.equal(partly.window.firstFailingInstant, F - 2 * HOUR);
  assert.equal(partly.window.firstPassingInstantAfter, null);
  assert.equal(partly.stopped.reason, 'used all 13 runs');
  let clock = 0;
  const timed = await search(() => true, { timePerFailureMs: 3500, now: () => (clock += 1000) });
  assert.deepEqual([timed.runs, timed.stopped.reason], [3, 'used all 3500 ms']);
});

test('findWindow: a run that errors or skips stops the search and is never read as a pass', async () => {
  const errored = await search(() => true, {}, { outcome: (t) => (t === F - 3 * HOUR ? 'error' : undefined) });
  assert.deepEqual([errored.runs, errored.window.kind, errored.stopped.reason], [2, 'unknown', 'a run failed to produce a result: timed out after 10000 ms']);
  const skipped = await search(() => true, {}, { outcome: (t) => (t === F - HOUR ? 'skipped' : undefined) });
  assert.deepEqual([skipped.runs, skipped.stopped.reason], [1, 'a run reported the test as skipped']);
});

test('findWindow: each run gets max(10 s, 10 × the confirmation re-run’s duration)', async () => {
  for (const [rerunMs, want] of [[200, 10_000], [3_000, 30_000], [undefined, 10_000]]) {
    assert.equal(runTimeoutMs(rerunMs), want);
    const { calls } = await search(() => true, { rerunMs, runsPerFailure: 2 });
    assert.ok(calls.every((c) => c.timeoutMs === want), String(rerunMs));
  }
});

test('findWindow: every run keeps the starting scenario’s tick setting', async () => {
  for (const tick of [true, false]) {
    const { run, calls } = scripted((t) => t >= F - 2 * HOUR && t < F + 4 * HOUR);
    await findWindow({ scenario: { ...TOKYO_NOON, tick }, result: RESULT, rerunMs: 300 }, { dir: '/p', adapter: nodeTestAdapter, run });
    assert.ok(calls.length > 0 && calls.every((c) => c.tick === tick), String(tick));
  }
});
