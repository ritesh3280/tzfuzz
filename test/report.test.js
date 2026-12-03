import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeFailure, formatRange, formatDuration, formatOffset, terminalSummary, reportMarkdown, reportJson, fence } from '../dist/report.js';
import { buildScenarios } from '../dist/scenarios.js';

const HOUR = 3_600_000;
const intl = (instant, zone) => new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'short' }).format(instant);
const scenarioIn = (zone, category, pick = (all) => all[0]) => pick(buildScenarios({ zones: [zone], categories: [category], year: 2026 }));
const RESULT = { id: 't.js > x', file: 't.js', name: 'x', suites: [], title: 'x', kind: 'test', status: 'failed', message: 'boom' };

function shrunkWith({ zone = 'Asia/Shanghai', category = 'early', pick, start = null, end = null, kind = 'time-dependent', underAMinute = false, edgePrecision = 'minute', zones, zonesSkipped, stopped, test = RESULT } = {}) {
  const scenario = scenarioIn(zone, category, pick);
  return {
    outcome: 'shrunk', test, start: scenario,
    window: { kind, zone, tick: scenario.tick, firstFailingInstant: start, firstPassingInstantAfter: end, underAMinute, edgePrecision },
    ...(zones ? { zones } : {}), ...(zonesSkipped ? { zonesSkipped } : {}),
    repro: `cd /p && TZ=${zone} node --test`, runs: 30, ...(stopped ? { stopped } : {}),
  };
}

const zoneRow = (zone, offsetMinutes, status, reason) => ({ zone, status, instant: 0, offsetMinutes, ...(reason ? { reason } : {}) });

test('formatRange, formatDuration, formatOffset', () => {
  assert.equal(intl(Date.UTC(2026, 5, 14, 16), 'Asia/Shanghai'), '2026-06-15 00:00');
  assert.equal(formatRange(Date.UTC(2026, 5, 14, 16), Date.UTC(2026, 5, 15, 0), 'Asia/Shanghai'), '2026-06-15 00:00–08:00');
  assert.equal(formatRange(Date.UTC(2026, 5, 14, 16), Date.UTC(2026, 5, 15, 0), 'UTC'), '2026-06-14 16:00–24:00');
  assert.equal(formatRange(Date.UTC(2026, 10, 1, 4), Date.UTC(2026, 10, 2, 5), 'America/New_York'), '2026-11-01 00:00–24:00');
  assert.equal(formatRange(Date.UTC(2026, 10, 1, 4), Date.UTC(2026, 10, 2, 5), 'UTC'), '2026-11-01 04:00 – 2026-11-02 05:00');
  assert.equal(formatRange(Date.UTC(2026, 5, 15, 22), Date.UTC(2026, 5, 16, 2), 'UTC'), '2026-06-15 22:00 – 2026-06-16 02:00');
  assert.deepEqual([30 * 60_000, 8 * HOUR, 25 * HOUR, 30 * 24 * HOUR + HOUR, 90 * 60_000].map(formatDuration), ['30 min', '8 h', '25 h', '30 days', '1.5 h']);
  assert.deepEqual([0, 330, -150, 765, -660].map(formatOffset), ['UTC+00:00', 'UTC+05:30', 'UTC-02:30', 'UTC+12:45', 'UTC-11:00']);
});

test('describeFailure: each window shape', () => {
  assert.equal(
    describeFailure(shrunkWith({ start: Date.UTC(2026, 5, 14, 16), end: Date.UTC(2026, 5, 15, 0) })),
    'fails 2026-06-15 00:00–08:00 local in Asia/Shanghai (2026-06-14 16:00–24:00 UTC), 8 h',
  );
  assert.equal(
    describeFailure(shrunkWith({ zone: 'America/New_York', category: 'change-at', pick: (all) => all.at(-1), start: Date.UTC(2026, 10, 1, 4), end: Date.UTC(2026, 10, 2, 5) })),
    'fails 2026-11-01 00:00–24:00 local in America/New_York (2026-11-01 04:00 – 2026-11-02 05:00 UTC), 25 h',
  );
  assert.equal(
    describeFailure(shrunkWith({ zone: 'America/New_York', start: Date.UTC(2026, 10, 1, 4), end: Date.UTC(2026, 11, 1, 5) })),
    'fails 2026-11-01 00:00 – 2026-12-01 00:00 local in America/New_York (2026-11-01 04:00 – 2026-12-01 05:00 UTC), 30 days',
  );
  assert.equal(
    describeFailure(shrunkWith({ zone: 'America/New_York', start: Date.UTC(2026, 10, 1, 5, 59, 59, 999), end: Date.UTC(2026, 10, 1, 6), underAMinute: true })),
    'fails for under a minute at 2026-11-01 01:59 local in America/New_York (2026-11-01 05:59 UTC)',
  );
  assert.equal(
    describeFailure(shrunkWith({ end: Date.UTC(2026, 5, 15, 0) })),
    'fails until 2026-06-15 08:00 local in Asia/Shanghai (2026-06-15 00:00 UTC), from more than 180 days earlier',
  );
  assert.equal(
    describeFailure(shrunkWith({ start: Date.UTC(2026, 5, 14, 16) })),
    'fails from 2026-06-15 00:00 local in Asia/Shanghai (2026-06-14 16:00 UTC) until more than 180 days later',
  );
  assert.equal(describeFailure(shrunkWith({ zone: 'Asia/Kolkata', kind: 'zone-only' })), 'fails at every time checked in Asia/Kolkata (zone-only)');
  assert.equal(
    describeFailure(shrunkWith({ kind: 'unknown', stopped: { step: 'window', reason: 'used all 60 runs' } })),
    'the failing time window wasn’t found; search stopped: used all 60 runs',
  );
  assert.equal(describeFailure(shrunkWith({})), 'the failing time window’s edges weren’t found');
});

test('describeFailure: a zone-only failure in several zones names them and drops the single-zone wording', () => {
  const failing = ['Asia/Shanghai', 'Asia/Tokyo', 'Asia/Kolkata', 'Asia/Dubai', 'Australia/Sydney', 'Pacific/Auckland', 'Pacific/Kiritimati'];
  const passing = ['UTC', 'Europe/London', 'Europe/Berlin', 'Africa/Cairo', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Sao_Paulo', 'Pacific/Honolulu'];
  const zones = [...failing.map((zone) => zoneRow(zone, 0, 'failed')), ...passing.map((zone) => zoneRow(zone, 0, 'passed'))];
  assert.equal(zones.length, 17);
  assert.equal(
    describeFailure(shrunkWith({ kind: 'zone-only', zones: { zones, summary: 'listed', runs: 17 } })),
    'fails at every time checked; fails in 7 of 17 zones: Asia/Shanghai, Asia/Tokyo, Asia/Kolkata, Asia/Dubai, Australia/Sydney, Pacific/Auckland and 1 more',
  );
  const one = [zoneRow('Asia/Kolkata', 330, 'failed'), zoneRow('UTC', 0, 'passed')];
  assert.equal(
    describeFailure(shrunkWith({ zone: 'Asia/Kolkata', kind: 'zone-only', zones: { zones: one, summary: 'listed', runs: 2 } })),
    'fails at every time checked in Asia/Kolkata (zone-only); fails in 1 of 2 zones: Asia/Kolkata',
  );
});

test('describeFailure: nearly every zone failing names the zones that pass, and long zone lists are capped at six names', () => {
  const window = { start: Date.UTC(2026, 5, 14, 16), end: Date.UTC(2026, 5, 15, 0) };
  const zoneClause = (failing, passing) => {
    const zones = [...failing.map((zone) => zoneRow(zone, 0, 'failed')), ...passing.map((zone) => zoneRow(zone, 0, 'passed'))];
    return describeFailure(shrunkWith({ ...window, zones: { zones, summary: 'listed', runs: zones.length } })).split('; ')[1];
  };
  const names = (count, prefix = 'f') => Array.from({ length: count }, (_, i) => `${prefix}${i + 1}`);
  assert.equal(zoneClause(names(16), ['America/New_York']), 'fails in every zone except America/New_York (16 of 17)');
  assert.equal(zoneClause(names(7), names(3, 'p')), 'fails in every zone except p1, p2, p3 (7 of 10)');
  assert.equal(zoneClause(names(6), ['p1']), 'fails in 6 of 7 zones: f1, f2, f3, f4, f5, f6');
  assert.equal(zoneClause(names(7), names(4, 'p')), 'fails in 7 of 11 zones: f1, f2, f3, f4, f5, f6 and 1 more');
  assert.equal(zoneClause(names(12), names(5, 'p')), 'fails in 12 of 17 zones: f1, f2, f3, f4, f5, f6 and 6 more');
});

test('describeFailure: zone summaries in words', () => {
  const window = { start: Date.UTC(2026, 5, 14, 16), end: Date.UTC(2026, 5, 15, 0) };
  const withZones = (summary, zones, extra = {}) => describeFailure(shrunkWith({ ...window, ...extra, zones: { zones, summary, runs: zones.length } })).split('; ')[1];
  const ahead = [zoneRow('Asia/Tokyo', 540, 'failed'), zoneRow('Europe/London', 60, 'failed'), zoneRow('UTC', 0, 'passed')];
  assert.equal(withZones('ahead-of-utc', ahead), 'fails in every zone ahead of UTC (2 of 3)');
  assert.equal(withZones('behind-utc', [zoneRow('America/New_York', -240, 'failed'), zoneRow('UTC', 0, 'passed')]), 'fails in every zone behind UTC (1 of 2)');
  assert.equal(withZones('not-utc', [zoneRow('Asia/Tokyo', 540, 'failed'), zoneRow('America/New_York', -240, 'failed'), zoneRow('UTC', 0, 'passed')]), 'fails in every zone not at UTC+00:00 (2 of 3)');
  assert.equal(withZones('every-zone', [zoneRow('Asia/Tokyo', 540, 'failed'), zoneRow('UTC', 0, 'failed')]), 'fails in every zone tested (2 of 2)');
  const fallBack = [zoneRow('America/New_York', -300, 'failed'), zoneRow('Europe/London', 0, 'failed'), zoneRow('Asia/Tokyo', null, 'not applicable')];
  assert.equal(withZones('every-zone', fallBack, { zone: 'America/New_York', category: 'change-at', pick: (all) => all.at(-1) }), 'fails at the clock change in every zone that has one (2 of 2)');
  assert.equal(
    withZones('listed', [zoneRow('Asia/Kolkata', 330, 'failed'), zoneRow('America/St_Johns', -150, 'failed'), zoneRow('UTC', 0, 'passed'), zoneRow('Asia/Tokyo', null, 'not applicable')]),
    'fails in 2 of 3 zones: Asia/Kolkata, America/St_Johns',
  );
  assert.equal(
    withZones('listed', [zoneRow('Asia/Kolkata', 330, 'failed'), zoneRow('UTC', 0, 'passed'), zoneRow('Asia/Tokyo', 540, 'not checked', 'boom')]),
    'fails in 1 of 2 zones (1 not checked): Asia/Kolkata',
  );
});

test('describeFailure: zones skipped, coarse edges, stopped, failing now, and not shrunk', () => {
  assert.equal(
    describeFailure(shrunkWith({ start: Date.UTC(2026, 5, 14, 16), end: Date.UTC(2026, 5, 15, 0), zonesSkipped: 'the project sets TZ itself' })),
    'fails 2026-06-14 16:00–24:00 UTC, 8 h; the project sets TZ itself, so times are in UTC and other zones weren’t tried',
  );
  assert.equal(
    describeFailure(shrunkWith({ start: Date.UTC(2026, 5, 14, 16), end: Date.UTC(2026, 5, 15, 0), edgePrecision: 'coarse', stopped: { step: 'zones', reason: 'used all 60 runs' } }), true),
    'fails 2026-06-15 00:00–08:00 local in Asia/Shanghai (2026-06-14 16:00–24:00 UTC), 8 h; edges to within a few minutes (runs took over 30 s); search stopped: used all 60 runs; also failing right now',
  );
  assert.equal(describeFailure({ outcome: 'not shrunk', test: RESULT, reason: 'never reproduced alone' }), 'not shrunk: never reproduced alone');
});

test('fence: always longer than any run of backticks in the text', () => {
  assert.equal(fence('plain'), '```\nplain\n```');
  assert.equal(fence('a ``` b', 'sh'), '````sh\na ``` b\n````');
  assert.equal(fence('``x````'), '`````\n``x````\n`````');
});

const shanghaiEarly = scenarioIn('Asia/Shanghai', 'early');
const kolkataEarly = scenarioIn('Asia/Kolkata', 'early');
const confirmedFailure = { test: { ...RESULT, id: 't.js > dandy', title: 'dandy', message: 'expected `a` to be ```b```' }, failsAtRealTime: true, scenariosInOrder: [{ scenario: shanghaiEarly, result: RESULT, confirmation: 'confirmed', rerunMs: 100, zoneOverridden: false }] };
const lowFailure = { test: { ...RESULT, id: 't.js > order', title: 'order' }, failsAtRealTime: false, scenariosInOrder: [{ scenario: kolkataEarly, result: RESULT, confirmation: "didn't reproduce alone", rerunMs: 100, zoneOverridden: false }] };
const INPUT = {
  version: '0.1.0',
  options: { dir: '/p', runner: 'node:test', preset: 'quick', year: 2026, concurrency: 2, shrink: true },
  sweep: {
    baseline: {
      comparable: 7,
      excluded: [
        { test: { ...RESULT, id: 't.js > broken' }, reason: 'failed', passedIn: [] },
        { test: { ...RESULT, id: 't.js > ny-only' }, reason: 'failed', passedIn: [kolkataEarly] },
        { test: { ...RESULT, id: 't.js > flips' }, reason: 'flaky' },
      ],
      failsAtRealTime: [],
    },
    failuresByTestId: [confirmedFailure, lowFailure],
    unmatched: [{ scenario: shanghaiEarly, test: { ...RESULT, id: 't.js > on Jun 15' } }],
    errors: [{ scenario: kolkataEarly, error: 'timed out after 60000 ms' }],
    stats: { runs: 30, confirmations: 2, durationMs: 1000, scenarioTimeoutMs: 60000, controlInstant: 0 },
    environment: { node: 'v24.4.1', tzdata: '2025b' },
  },
  shrunk: [{
    ...shrunkWith({ start: Date.UTC(2026, 5, 14, 16), end: Date.UTC(2026, 5, 15, 0), zones: { zones: [zoneRow('Asia/Tokyo', 540, 'failed'), zoneRow('UTC', 0, 'passed')], summary: 'ahead-of-utc', runs: 2 } }),
    test: confirmedFailure.test,
  }],
  scenarioCount: 24,
  startedAt: Date.UTC(2026, 10, 30, 21),
  finishedAt: Date.UTC(2026, 10, 30, 21, 0, 12, 300),
  writtenTo: ['/p/.tzfuzz/report.md', '/p/.tzfuzz/report.json'],
};

test('terminalSummary: counts, one line per confirmed failure, and the other groups', () => {
  assert.equal(terminalSummary(INPUT), [
    'tzfuzz: 7 tests compared across 24 scenarios in 12.3 s: 1 new failure',
    '  ✖ t.js > dandy',
    '    fails 2026-06-15 00:00–08:00 local in Asia/Shanghai (2026-06-14 16:00–24:00 UTC), 8 h; fails in every zone ahead of UTC (1 of 2); also failing right now',
    '  low confidence (failed, but not when re-run alone): t.js > order',
    '  fail in your setup but passed in some scenarios: 1 test',
    '  excluded: 3 tests (see the report)',
    '  unmatched: 1 result whose test names changed under the fake clock',
    '  errors: 1 scenario produced no results',
    'Reports: /p/.tzfuzz/report.md, /p/.tzfuzz/report.json',
  ].join('\n'));
  const unshrunk = terminalSummary({ ...INPUT, shrunk: [], writtenTo: undefined });
  assert.match(unshrunk, /\n {4}fails in 1 scenario: Asia\/Shanghai@early; also failing right now\n/);
  assert.doesNotMatch(unshrunk, /Reports:/);
});

const tokyoEarly = scenarioIn('Asia/Tokyo', 'early');
const failureIn = (name, scenarios) => ({
  test: { ...RESULT, id: `t.js > ${name}`, name, title: name, message: `message ${name}` },
  failsAtRealTime: false,
  scenariosInOrder: scenarios.map((scenario) => ({ scenario, result: RESULT, confirmation: 'confirmed', rerunMs: 100, zoneOverridden: false })),
});
const GROUPED = {
  ...INPUT,
  sweep: {
    ...INPUT.sweep,
    failuresByTestId: [
      ...['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'].map((name) => failureIn(name, [shanghaiEarly, kolkataEarly])),
      failureIn('b', [shanghaiEarly]),
      failureIn('c', [shanghaiEarly, kolkataEarly, tokyoEarly]),
      failureIn('d', [kolkataEarly, tokyoEarly]),
    ],
  },
  shrunk: [],
};

test('failures with exactly the same failing scenarios are one group, in the terminal summary, report.md and report.json', () => {
  assert.deepEqual(terminalSummary(GROUPED).split('\n').slice(0, 15), [
    'tzfuzz: 7 tests compared across 24 scenarios in 12.3 s: 10 new failures in 4 groups',
    '  ✖ 7 tests fail in the same scenarios',
    '    fails in 2 scenarios: Asia/Shanghai@early, Asia/Kolkata@early',
    '    - t.js > a1',
    '    - t.js > a2',
    '    - t.js > a3',
    '    - t.js > a4',
    '    - t.js > a5',
    '    - and 2 more',
    '  ✖ t.js > b',
    '    fails in 1 scenario: Asia/Shanghai@early',
    '  ✖ t.js > c',
    '    fails in 3 scenarios: Asia/Shanghai@early, Asia/Kolkata@early, Asia/Tokyo@early',
    '  ✖ t.js > d',
    '    fails in 2 scenarios: Asia/Kolkata@early, Asia/Tokyo@early',
  ]);
  const markdown = reportMarkdown(GROUPED);
  assert.ok(markdown.includes('10 new failures in 4 groups.\n'));
  assert.ok(markdown.includes('\n### 7 tests fail in the same scenarios\n\nfails in 2 scenarios: Asia/Shanghai@early, Asia/Kolkata@early\n'));
  assert.ok(markdown.includes('\n#### t.js > a3\n\nScenarios: Asia/Shanghai@early: confirmed, Asia/Kolkata@early: confirmed\n\n```\nmessage a3\n```\n'));
  assert.ok(markdown.includes('\n### t.js > b\n'));
  const { groups } = JSON.parse(reportJson(GROUPED));
  assert.deepEqual(groups.map((group) => group.tests.length), [7, 1, 1, 1]);
  assert.deepEqual(groups[0].tests[2], { id: 't.js > a3', message: 'message a3' });
  assert.equal(groups[0].shrunk, null);
});

test('a zone crash is a line in the terminal summary, a section in report.md and a field in report.json', () => {
  const crashed = { ...INPUT, sweep: { ...INPUT.sweep, zoneCrashes: [{ zone: 'Pacific/Pago_Pago', runs: 7, error: 'timed out after 60000 ms' }] } };
  assert.ok(terminalSummary(crashed).includes('\n  ✖ every run in Pacific/Pago_Pago crashed or timed out (7 of 7); the baseline passes\n'));
  assert.ok(reportMarkdown(crashed).includes('\n## Zones where every run crashed or timed out\n\nThe baseline and the clock control ran normally, so the project fails in these zones.\n\n- Pacific/Pago_Pago: 7 of 7 runs, for example: timed out after 60000 ms\n'));
  assert.deepEqual(JSON.parse(reportJson(crashed)).sweep.zoneCrashes, [{ zone: 'Pacific/Pago_Pago', runs: 7, error: 'timed out after 60000 ms' }]);
  assert.ok(!terminalSummary(INPUT).includes('every run in'));
  assert.ok(!reportMarkdown(INPUT).includes('every run crashed'));
});

test('reportMarkdown: header, every section, the message fenced safely, the zone table and the repro', () => {
  const markdown = reportMarkdown(INPUT);
  assert.match(markdown, /^# tzfuzz report\n\ntzfuzz 0\.1\.0, Node v24\.4\.1, tzdata 2025b, node:test, preset quick, year 2026, run 2026-11-30T21:00:00\.000Z\n/);
  for (const heading of ['## New failures', '### t.js > dandy', '## Low confidence', '## Fail in your setup but passed in some scenarios', '## Excluded', '## Unmatched', '## Errors']) {
    assert.ok(markdown.includes(`\n${heading}\n`), heading);
  }
  assert.ok(markdown.includes('\n````\nexpected `a` to be ```b```\n````\n'));
  assert.ok(markdown.includes('| Asia/Tokyo | UTC+09:00 | failed |\n| UTC | UTC+00:00 | passed |'));
  assert.ok(markdown.includes('```sh\ncd /p && TZ=Asia/Shanghai node --test\n```'));
  assert.ok(markdown.includes('- t.js > ny-only (failed): passed in Asia/Kolkata@early'));
  assert.ok(!markdown.includes('t.js > broken (failed): passed'));
  assert.ok(markdown.includes('- t.js > order: Asia/Kolkata@early: didn\'t reproduce alone'));
  assert.ok(markdown.includes('- Asia/Kolkata@early: timed out after 60000 ms'));
  const empty = reportMarkdown({ ...INPUT, sweep: { ...INPUT.sweep, failuresByTestId: [], unmatched: [], errors: [], baseline: { ...INPUT.sweep.baseline, excluded: [] } }, shrunk: [] });
  assert.equal(empty.split('\n## ').length, 1);
  assert.match(empty, /7 tests compared across 24 scenarios, 0 new failures\.\n$/);
});

test('reportJson: plain data that reads back the same', () => {
  const parsed = JSON.parse(reportJson(INPUT));
  assert.equal(parsed.schema, 1);
  assert.equal(parsed.tzfuzz, '0.1.0');
  assert.deepEqual(parsed.environment, { node: 'v24.4.1', tzdata: '2025b' });
  assert.deepEqual(parsed.sweep, JSON.parse(JSON.stringify(INPUT.sweep)));
  assert.deepEqual(parsed.shrunk, JSON.parse(JSON.stringify(INPUT.shrunk)));
  assert.deepEqual([parsed.startedAt, parsed.finishedAt], ['2026-11-30T21:00:00.000Z', '2026-11-30T21:00:12.300Z']);
});

test('reportMarkdown: a | inside a zone reason doesn’t break the table', () => {
  const zones = [zoneRow('Asia/Tokyo', 540, 'not checked', 'a run failed to produce a result: a | b'), zoneRow('UTC', 0, 'passed')];
  const markdown = reportMarkdown({ ...INPUT, shrunk: [{ ...INPUT.shrunk[0], zones: { zones, summary: 'listed', runs: 1 } }] });
  const row = markdown.split('\n').find((line) => line.startsWith('| Asia/Tokyo'));
  assert.equal(row, '| Asia/Tokyo | UTC+09:00 | not checked (a run failed to produce a result: a \\| b) |');
  assert.equal(row.replaceAll('\\|', '').split('|').length, 5);
});

test('reportMarkdown: the repro says to read this test’s own result, not the exit code', () => {
  const markdown = reportMarkdown(INPUT);
  assert.ok(markdown.includes('Look for this test’s own result in the output: other broken tests or hooks in the suite can make the command exit non-zero on their own.\n\n```sh\n'));
});
