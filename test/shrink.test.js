import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { findWindow, findZones, failureRunner, ownScenario, summarizeZones, changeKindOf, runTimeoutMs, shrink, reproCommand, shellQuote, localIso } from '../dist/shrink.js';
import { runScenario, REGISTER_URL } from '../dist/runner.js';
import { nodeTestAdapter } from '../dist/adapters/node-test.js';
import { vitestAdapter } from '../dist/adapters/vitest.js';
import { buildScenarios, DEFAULT_ZONES } from '../dist/scenarios.js';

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

const offsetOf = (instant, zone) => {
  const match = /GMT(?:([+-])(\d{2}):(\d{2}))?/.exec(localParts(instant, zone).offset);
  return match[1] ? (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) : 0;
};

function oracleLocal0030OnJune15(zone) {
  let instant = Date.UTC(2026, 5, 15, 0, 30);
  for (let i = 0; i < 3; i++) instant = Date.UTC(2026, 5, 15, 0, 30) - offsetOf(instant, zone) * MINUTE;
  return instant;
}

function oracleFallBack2026(zone) {
  for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += HOUR) {
    if (offsetOf(t + HOUR, zone) < offsetOf(t, zone)) {
      let low = t;
      let high = t + HOUR;
      while (high - low > MINUTE) {
        const middle = low + Math.floor((high - low) / 2 / MINUTE) * MINUTE;
        if (offsetOf(middle, zone) < offsetOf(t, zone)) high = middle;
        else low = middle;
      }
      return high;
    }
  }
  return null;
}

const WHOLE_HOUR = (zone) => (instant) => offsetOf(instant, zone) % 60 !== 0;

for (const [label, zone, category, title, pickInstant, fails, summary, pick] of [
  ['the Shanghai date check at early', 'Asia/Shanghai', 'early', 'today in UTC is today locally', oracleLocal0030OnJune15, ORACLES['today in UTC is today locally'], 'ahead-of-utc'],
  ['New York’s day length at its fall-back', 'America/New_York', 'change-at', 'today is 24 hours long', oracleFallBack2026, ORACLES['today is 24 hours long'], 'every-zone', (all) => all.at(-1)],
  ['the whole-hour offset at Kolkata early', 'Asia/Kolkata', 'early', 'the offset from UTC is a whole number of hours', oracleLocal0030OnJune15, WHOLE_HOUR, 'listed'],
]) {
  test(`findZones: ${label}, each zone at its own scenario, as an Intl oracle computes it`, async () => {
    const start = await failingStart(scenarioIn(zone, category, pick), title);
    const found = await findZones(start, { dir: SHRINK_DIR, adapter: nodeTestAdapter, year: 2026 });
    const expected = [...DEFAULT_ZONES].sort().map((z) => {
      const instant = pickInstant(z);
      if (instant === null) return { zone: z, status: 'not applicable', instant: null, offsetMinutes: null };
      return { zone: z, status: fails(z)(instant) ? 'failed' : 'passed', instant, offsetMinutes: offsetOf(instant, z) };
    });
    assert.deepEqual(found.zones, expected);
    assert.equal(found.summary, summary);
    assert.equal(found.stopped, undefined);
    assert.equal(found.runs, expected.filter((z) => z.status !== 'not applicable').length);
  });
}

const row = (zone, offsetMinutes, status) => ({ zone, status, instant: 0, offsetMinutes });
const AHEAD = [row('A', 60, 'failed'), row('B', 330, 'failed'), row('U', 0, 'passed'), row('W', -300, 'passed')];

test('summarizeZones: each summary needs the failing zones to be exactly those zones', () => {
  assert.equal(summarizeZones(AHEAD), 'ahead-of-utc');
  assert.equal(summarizeZones([...AHEAD.slice(0, 3), row('W', -300, 'failed')]), 'not-utc');
  assert.equal(summarizeZones([row('A', 60, 'failed'), row('B', 330, 'passed'), row('U', 0, 'passed'), row('W', -300, 'passed')]), 'listed');
  assert.equal(summarizeZones([row('A', 60, 'passed'), row('U', 0, 'passed'), row('W', -300, 'failed'), row('X', -600, 'failed')]), 'behind-utc');
  assert.equal(summarizeZones([row('A', 60, 'passed'), row('U', 0, 'failed'), row('W', -300, 'failed')]), 'listed');
  assert.equal(summarizeZones([row('A', 60, 'failed'), row('U', 0, 'passed'), row('W', -300, 'failed')]), 'not-utc');
  assert.equal(summarizeZones([row('A', 60, 'failed'), row('U', 0, 'failed'), row('W', -300, 'passed')]), 'listed');
});

test('summarizeZones: every-zone wins when all applicable zones fail, and nothing is claimed from partial or empty data', () => {
  assert.equal(summarizeZones([row('A', 60, 'failed'), row('B', 120, 'failed'), row('N', null, 'not applicable')]), 'every-zone');
  assert.equal(summarizeZones([row('A', 60, 'failed'), row('U', 0, 'passed'), row('N', null, 'not applicable')]), 'ahead-of-utc');
  assert.equal(summarizeZones([...AHEAD, { ...row('C', 120, 'not checked'), reason: 'used all 60 runs' }]), 'listed');
  assert.equal(summarizeZones([row('A', 60, 'passed'), row('U', 0, 'passed')]), 'listed');
});

test('ownScenario: the same category and, for clock changes, the same kind of change', () => {
  const nyFallBack = scenarioIn('America/New_York', 'change-at', (all) => all.at(-1));
  assert.equal(changeKindOf(nyFallBack.key), 'overlap');
  assert.equal(ownScenario('America/New_York', nyFallBack, 2026).instant, nyFallBack.instant);
  assert.equal(ownScenario('Europe/London', nyFallBack, 2026).instant, Date.UTC(2026, 9, 25, 1));
  assert.equal(ownScenario('Australia/Sydney', nyFallBack, 2026).instant, Date.UTC(2026, 3, 4, 16));
  assert.equal(ownScenario('Asia/Tokyo', nyFallBack, 2026), null);
  const nySpring = scenarioIn('America/New_York', 'change-at', (all) => all[0]);
  assert.equal(changeKindOf(nySpring.key), 'gap');
  assert.equal(ownScenario('Europe/London', nySpring, 2026).instant, Date.UTC(2026, 2, 29, 1));
  assert.equal(changeKindOf('early'), null);
  const tokyoEarly = ownScenario('Asia/Tokyo', scenarioIn('Asia/Shanghai', 'early'), 2026);
  assert.deepEqual([tokyoEarly.zone, tokyoEarly.id, tokyoEarly.instant], ['Asia/Tokyo', 'Asia/Tokyo@early', Date.UTC(2026, 5, 14, 15, 30)]);
});

function zoneScripted(failsInZone, { outcome } = {}) {
  const calls = [];
  const run = async (dir, adapter, scenario, options) => {
    calls.push({ zone: scenario.zone, instant: scenario.instant, ...options });
    const special = outcome?.(scenario.zone);
    if (special === 'error') return { scenario, status: 'error', tests: [], error: 'boom', durationMs: 10 };
    const status = special ?? (failsInZone(scenario.zone, scenario.instant) ? 'failed' : 'passed');
    return { scenario, status: 'ok', tests: [{ ...RESULT, status }], durationMs: 100 };
  };
  return { run, calls };
}

const DUBAI_EARLY = scenarioIn('Asia/Dubai', 'early');

test('findZones: adds the starting zone when it isn’t a default, and runs every zone once, in order', async () => {
  const { run, calls } = zoneScripted((zone) => zone === 'Asia/Dubai');
  const found = await findZones({ scenario: DUBAI_EARLY, result: RESULT, rerunMs: 300 }, { dir: '/p', adapter: nodeTestAdapter, year: 2026, run });
  const names = [...DEFAULT_ZONES, 'Asia/Dubai'].sort();
  assert.deepEqual(found.zones.map((z) => z.zone), names);
  assert.deepEqual(calls.map((c) => c.zone), names);
  assert.ok(calls.every((c) => c.only === RESULT && c.timeoutMs === 10_000));
  assert.equal(found.zones.find((z) => z.zone === 'Asia/Dubai').status, 'failed');
  assert.equal(found.summary, 'listed');
});

test('findZones: a run that errors or skips marks only that zone not checked', async () => {
  const { run } = zoneScripted(() => true, { outcome: (zone) => (zone === 'Asia/Tokyo' ? 'error' : zone === 'Europe/London' ? 'skipped' : undefined) });
  const found = await findZones({ scenario: DUBAI_EARLY, result: RESULT, rerunMs: 300 }, { dir: '/p', adapter: nodeTestAdapter, year: 2026, run });
  const notChecked = found.zones.filter((z) => z.status === 'not checked');
  assert.deepEqual(notChecked.map((z) => [z.zone, z.reason]), [
    ['Asia/Tokyo', 'a run failed to produce a result: boom'],
    ['Europe/London', 'a run reported the test as skipped'],
  ]);
  assert.equal(found.zones.filter((z) => z.status === 'failed').length, 16);
  assert.deepEqual([found.summary, found.stopped], ['listed', undefined]);
});

test('findZones: shares the run budget with findWindow, and stops the rest when it runs out', async () => {
  const { run, calls } = zoneScripted((zone, instant) => zone === 'Asia/Tokyo' && instant >= F - 2 * HOUR && instant < F + 4 * HOUR);
  const start = { scenario: TOKYO_NOON, result: RESULT, rerunMs: 300 };
  const runner = failureRunner(start, { dir: '/p', adapter: nodeTestAdapter, run, runsPerFailure: 30 });
  const windowSearch = await findWindow(start, { dir: '/p', adapter: nodeTestAdapter, runner });
  const zoneSearch = await findZones(start, { dir: '/p', adapter: nodeTestAdapter, year: 2026, runner });
  assert.equal(windowSearch.runs + zoneSearch.runs, 30);
  assert.equal(calls.length, 30);
  assert.deepEqual(zoneSearch.stopped, { step: 'zones', reason: 'used all 30 runs' });
  const checked = zoneSearch.zones.filter((z) => z.status === 'failed' || z.status === 'passed');
  assert.equal(checked.length, zoneSearch.runs);
  assert.ok(zoneSearch.zones.slice(checked.length).every((z) => z.status === 'not checked' && z.reason === 'used all 30 runs'));
  assert.equal(zoneSearch.summary, 'listed');
});

test('summarizeZones: a zone not checked blocks any claim, even one the checked zones would support', () => {
  const allChecked = [row('A', 60, 'failed'), row('B', 330, 'failed'), row('U', 0, 'passed')];
  assert.equal(summarizeZones(allChecked), 'ahead-of-utc');
  assert.equal(summarizeZones([...allChecked, { ...row('W', -300, 'not checked'), reason: 'used all 60 runs' }]), 'listed');
  assert.equal(summarizeZones([row('A', 60, 'failed'), { ...row('B', 120, 'not checked'), reason: 'boom' }]), 'listed');
});

const VITEST_DIR = fileURLToPath(new URL('./fixtures/vitest-basic', import.meta.url));
const sh = (command) => spawnSync('sh', ['-c', command], { encoding: 'utf8', timeout: 120_000, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
const asConfirmed = (start) => ({ test: start.result, failsAtRealTime: false, scenariosInOrder: [{ ...start, confirmation: 'confirmed', zoneOverridden: false }] });

function filesUnder(dir) {
  return readdirSync(dir, { recursive: true }).map((name) => [name, statSync(path.join(dir, name)).mtimeMs]).sort();
}

test('shellQuote: what sh reads back is exactly the original word', () => {
  for (const word of ['plain', '', 'it’s', "it's", '$HOME', '`date`', 'a b', '^labs holidays(?: | > )today$', 'line\nbreak', "''"]) {
    assert.equal(sh(`printf '%s' ${shellQuote(word)}`).stdout, word, JSON.stringify(word));
  }
  assert.equal(shellQuote('Asia/Shanghai'), 'Asia/Shanghai');
});

test('localIso: local time with its offset, milliseconds only when present, read back to the same instant', () => {
  for (const [instant, zone, text] of [
    [Date.UTC(2026, 5, 14, 16), 'Asia/Shanghai', '2026-06-15T00:00:00+08:00'],
    [Date.UTC(2026, 10, 1, 5, 59, 59, 999), 'America/New_York', '2026-11-01T01:59:59.999-04:00'],
    [Date.UTC(2026, 5, 15, 12), 'UTC', '2026-06-15T12:00:00+00:00'],
    [Date.UTC(2026, 5, 14, 11, 15), 'Pacific/Chatham', '2026-06-15T00:00:00+12:45'],
    [Date.UTC(2026, 5, 15, 2, 30), 'America/St_Johns', '2026-06-15T00:00:00-02:30'],
  ]) {
    assert.equal(localIso(instant, zone), text);
    assert.equal(Date.parse(text), instant);
  }
});

const fakeAdapter = (env = {}) => ({
  name: 'fake', detect: () => true, parse: () => [],
  command: ({ only, resultsFile }) => ({ args: [`${SHRINK_DIR}/node_modules/runner.mjs`, ...(resultsFile ? ['--results', resultsFile] : []), '-t', only.title], env }),
});

test('reproCommand: cd, CI=1, the zone, the instant, the register and the script’s own variables', () => {
  const start = { scenario: TOKYO_NOON, result: { ...RESULT, title: "it's 9 o'clock" }, rerunMs: 300 };
  const repro = reproCommand(SHRINK_DIR, fakeAdapter({ FOO: 'a b', TZ: 'UTC', NODE_OPTIONS: '--max-old-space-size=100' }), start, F);
  assert.equal(
    repro,
    `cd ${shellQuote(SHRINK_DIR)} && FOO='a b' TZ=Asia/Tokyo NODE_OPTIONS='--import ${REGISTER_URL} --max-old-space-size=100' CI=1 TZFUZZ_NOW=2026-06-15T21:00:00+09:00 node node_modules/runner.mjs -t 'it'\\''s 9 o'\\''clock'`,
  );
  const frozen = reproCommand(SHRINK_DIR, fakeAdapter(), { ...start, scenario: { ...TOKYO_NOON, tick: false } }, F);
  assert.match(frozen, / TZFUZZ_TICK=0 /);
  assert.doesNotMatch(repro, /TZFUZZ_TICK/);
});

test('reproCommand: no results-collection flags for node:test or Vitest, and Vitest keeps --pool=forks', async () => {
  const shanghai = scenarioIn('Asia/Shanghai', 'early');
  const nodeStart = await failingStart(shanghai, 'today in UTC is today locally');
  const nodeRepro = reproCommand(SHRINK_DIR, nodeTestAdapter, nodeStart, shanghai.instant);
  assert.doesNotMatch(nodeRepro, /--test-reporter/);
  assert.match(nodeRepro, /--test-name-pattern=/);
  const vitestRun = await runScenario(VITEST_DIR, vitestAdapter, shanghai);
  const result = vitestRun.tests.find((t) => t.title === 'today in UTC is today locally');
  const vitestRepro = reproCommand(VITEST_DIR, vitestAdapter, { scenario: shanghai, result, rerunMs: 300 }, shanghai.instant);
  assert.doesNotMatch(vitestRepro, /--reporter|--outputFile/);
  assert.match(vitestRepro, / --pool=forks /);
  assert.match(vitestRepro, / node (\.\.\/)+node_modules\/vitest\/vitest\.mjs run /);
});

test('shrink: the Shanghai date check, end to end, and its repro fails in a real shell with the fake date, then passes in UTC', async () => {
  const start = await failingStart(scenarioIn('Asia/Shanghai', 'early'), 'today in UTC is today locally');
  const progress = [];
  const [shrunk] = await shrink([asConfirmed(start)], { dir: SHRINK_DIR, adapter: nodeTestAdapter, year: 2026, onProgress: (p) => progress.push(p) });
  assert.equal(shrunk.outcome, 'shrunk');
  assert.deepEqual([local(shrunk.window.firstFailingInstant, 'Asia/Shanghai'), local(shrunk.window.firstPassingInstantAfter, 'Asia/Shanghai')], ['2026-06-15 00:00', '2026-06-15 08:00']);
  assert.equal(shrunk.zones.summary, 'ahead-of-utc');
  assert.equal(shrunk.stopped, undefined);
  assert.equal(shrunk.zones.runs, 17);
  assert.ok(shrunk.runs > 17 && shrunk.runs <= 60, String(shrunk.runs));
  assert.match(shrunk.repro, / TZFUZZ_NOW=2026-06-15T00:00:00\+08:00 /);
  assert.deepEqual(progress.map((p) => [p.done, p.total, p.test.title]), [[1, 1, 'today in UTC is today locally']]);
  const failing = sh(shrunk.repro);
  assert.notEqual(failing.status, 0, failing.stdout + failing.stderr);
  assert.match(failing.stdout + failing.stderr, /2026-06-15/);
  const inUtc = sh(shrunk.repro.replace(' TZ=Asia/Shanghai ', ' TZ=UTC '));
  assert.equal(inUtc.status, 0, inUtc.stdout + inUtc.stderr);
});

test('reproCommand: a Vitest repro fails in a real shell with the fake date, passes in UTC, and writes nothing into the project', async () => {
  const shanghai = scenarioIn('Asia/Shanghai', 'early');
  const run = await runScenario(VITEST_DIR, vitestAdapter, shanghai);
  const before = filesUnder(VITEST_DIR);
  for (const title of ['today in UTC is today locally', 'has no stored snapshot']) {
    const result = run.tests.find((t) => t.title === title);
    const repro = reproCommand(VITEST_DIR, vitestAdapter, { scenario: shanghai, result, rerunMs: 300 }, shanghai.instant);
    const outcome = sh(repro);
    assert.notEqual(outcome.status, 0, `${title}: ${outcome.stdout}${outcome.stderr}`);
    if (title === 'today in UTC is today locally') {
      assert.match(outcome.stdout + outcome.stderr, /2026-06-15/);
      const inUtc = sh(repro.replace(' TZ=Asia/Shanghai ', ' TZ=UTC '));
      assert.equal(inUtc.status, 0, inUtc.stdout + inUtc.stderr);
    }
  }
  assert.deepEqual(filesUnder(VITEST_DIR), before);
});

const fakeFailure = (title, entries) => {
  const result = { ...RESULT, id: `t.js > ${title}`, name: title, title };
  return { test: result, failsAtRealTime: false, scenariosInOrder: entries.map(([scenario, confirmation, extra = {}]) => ({ scenario, result, confirmation, rerunMs: 300, zoneOverridden: false, ...extra })) };
};

function shrinkScripted(failsAt, { delayMs = 0 } = {}) {
  const calls = [];
  let inFlight = 0;
  const state = { maxInFlight: 0 };
  const run = async (dir, adapter, scenario, options) => {
    inFlight++;
    state.maxInFlight = Math.max(state.maxInFlight, inFlight);
    calls.push({ zone: scenario.zone, instant: scenario.instant, title: options.only.title });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    inFlight--;
    return { scenario, status: 'ok', tests: [{ ...options.only, status: failsAt(options.only.title, scenario.zone, scenario.instant) ? 'failed' : 'passed' }], durationMs: 100 };
  };
  return { run, calls, state };
}

const TOKYO_WINDOW = (title, zone, t) => zone === 'Asia/Tokyo' && t >= F - 2 * HOUR && t < F + 4 * HOUR;
const LATER = { ...TOKYO_NOON, instant: F + HOUR, id: 'Asia/Tokyo@later' };

test('shrink: starts from the first confirmed scenario, and leaves the rest unshrunk with a reason', async () => {
  const { run, calls } = shrinkScripted(TOKYO_WINDOW);
  const failures = [
    fakeFailure('a', [[TOKYO_NOON, "didn't reproduce alone"], [LATER, 'confirmed']]),
    fakeFailure('b', [[TOKYO_NOON, "didn't reproduce alone"], [LATER, 'unconfirmed'], [TOKYO_NOON, 'not re-checked']]),
    fakeFailure('c', [[TOKYO_NOON, 'confirmed']]),
    fakeFailure('d', [[TOKYO_NOON, 'confirmed']]),
  ];
  const results = await shrink(failures, { dir: SHRINK_DIR, adapter: fakeAdapter(), year: 2026, run, maxFailures: 3 });
  assert.deepEqual(results.map((r) => [r.test.title, r.outcome, r.reason ?? null]), [
    ['a', 'shrunk', null], ['b', 'not shrunk', 'never reproduced alone'], ['c', 'shrunk', null], ['d', 'not shrunk', 'over the limit'],
  ]);
  assert.equal(results[0].start, LATER);
  assert.ok(calls.every((c) => c.title === 'a' || c.title === 'c'));
  assert.equal(calls.filter((c) => c.title === 'a').length, results[0].runs);
});

test('shrink: the repro uses the window’s first failing minute, or the start when there is none', async () => {
  const { run } = shrinkScripted((title, zone, t) => (title === 'always' ? true : TOKYO_WINDOW(title, zone, t)));
  const [windowed, always] = await shrink([fakeFailure('windowed', [[TOKYO_NOON, 'confirmed']]), fakeFailure('always', [[TOKYO_NOON, 'confirmed']])], { dir: SHRINK_DIR, adapter: fakeAdapter(), year: 2026, run });
  assert.match(windowed.repro, new RegExp(` TZFUZZ_NOW=${localIso(F - 2 * HOUR, 'Asia/Tokyo').replace('+', '\\+')} `));
  assert.equal(always.window.kind, 'zone-only');
  assert.match(always.repro, new RegExp(` TZFUZZ_NOW=${localIso(F, 'Asia/Tokyo').replace('+', '\\+')} `));
});

test('shrink: a zone-overridden failure gets no zone set, and the budget is shared by both steps', async () => {
  const { run, calls } = shrinkScripted(TOKYO_WINDOW);
  const [overridden, budgeted] = await shrink([
    fakeFailure('overridden', [[TOKYO_NOON, 'confirmed', { zoneOverridden: true }]]),
    fakeFailure('budgeted', [[TOKYO_NOON, 'confirmed']]),
  ], { dir: SHRINK_DIR, adapter: fakeAdapter(), year: 2026, run, runsPerFailure: 30 });
  assert.deepEqual([overridden.zones, overridden.zonesSkipped], [undefined, 'the project sets TZ itself']);
  assert.ok(calls.filter((c) => c.title === 'overridden').every((c) => c.zone === 'Asia/Tokyo'));
  assert.equal(overridden.runs, calls.filter((c) => c.title === 'overridden').length);
  assert.equal(budgeted.runs, 30);
  assert.deepEqual(budgeted.stopped, { step: 'zones', reason: 'used all 30 runs' });
});

test('shrink: failures run in parallel, never more than the concurrency at once', async () => {
  const { run, state } = shrinkScripted(() => true, { delayMs: 2 });
  const failures = ['a', 'b', 'c', 'd'].map((title) => fakeFailure(title, [[TOKYO_NOON, 'confirmed']]));
  const progress = [];
  await shrink(failures, { dir: SHRINK_DIR, adapter: fakeAdapter(), year: 2026, run, concurrency: 2, runsPerFailure: 5, onProgress: (p) => progress.push(p.done) });
  assert.equal(state.maxInFlight, 2);
  assert.deepEqual(progress, [1, 2, 3, 4]);
});

test('summarizeZones: zones tested on different dates (clock changes) never get an offset-based summary', () => {
  assert.equal(summarizeZones(AHEAD, true), 'listed');
  assert.equal(summarizeZones([row('A', 60, 'passed'), row('U', 0, 'passed'), row('W', -300, 'failed')], true), 'listed');
  assert.equal(summarizeZones([row('A', 60, 'failed'), row('B', 120, 'failed'), row('N', null, 'not applicable')], true), 'every-zone');
  assert.equal(summarizeZones(AHEAD), 'ahead-of-utc');
});

test('findZones: a clock-change failure that happens to fail only behind UTC is listed, not "behind-utc"', async () => {
  const nyFallBack = scenarioIn('America/New_York', 'change-at', (all) => all.at(-1));
  const novemberUtc = (zone, instant) => new Date(instant).getUTCMonth() === 10;
  const { run } = zoneScripted(novemberUtc);
  const found = await findZones({ scenario: nyFallBack, result: RESULT, rerunMs: 300 }, { dir: '/p', adapter: nodeTestAdapter, year: 2026, run });
  const failing = found.zones.filter((z) => z.status === 'failed');
  assert.ok(failing.length > 0 && failing.every((z) => z.offsetMinutes < 0), JSON.stringify(failing.map((z) => z.zone)));
  assert.ok(found.zones.some((z) => z.status === 'passed' && z.offsetMinutes >= 0));
  assert.equal(found.summary, 'listed');
});

test('reproCommand: a project reached through a symlink gets a repro that still runs, from the real folder', async () => {
  const { mkdtempSync, symlinkSync, realpathSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const links = mkdtempSync(path.join(tmpdir(), 'tzfuzz-symlink-'));
  try {
    const link = path.join(links, 'vitest-basic');
    symlinkSync(VITEST_DIR, link);
    const shanghai = scenarioIn('Asia/Shanghai', 'early');
    const run = await runScenario(link, vitestAdapter, shanghai);
    const result = run.tests.find((t) => t.title === 'today in UTC is today locally');
    const repro = reproCommand(link, vitestAdapter, { scenario: shanghai, result, rerunMs: 300 }, shanghai.instant);
    assert.ok(repro.startsWith(`cd ${shellQuote(realpathSync(VITEST_DIR))} && `), repro);
    const outcome = sh(repro);
    assert.match(outcome.stdout + outcome.stderr, /2026-06-15/);
    assert.notEqual(outcome.status, 0);
  } finally {
    rmSync(links, { recursive: true, force: true });
  }
});
