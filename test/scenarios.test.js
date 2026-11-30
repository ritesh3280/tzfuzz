import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ordinaryDay, instantsFor } from '../dist/scenarios.js';
import { wallTime, toInstant, transitions } from '../dist/tz.js';
import { installClock } from '../dist/clock/index.js';

// Facts below use the default zones in 2026, which are the same in tzdata 2025b through 2026f
// (checked against the IANA release notes). If one fails on a newer tzdata, check its NEWS first.

const DAY = 86_400_000;
const NY = 'America/New_York';
const iso = (t) => new Date(t).toISOString();
const byKey = (list) => Object.fromEntries(list.map((i) => [i.key, i]));
const TEST_ZONES = [
  'UTC', 'America/Los_Angeles', 'America/New_York', 'America/St_Johns', 'America/Sao_Paulo',
  'Europe/London', 'Europe/Berlin', 'Asia/Kolkata', 'Asia/Kathmandu', 'Asia/Shanghai',
  'Asia/Tokyo', 'Australia/Sydney', 'Australia/Lord_Howe', 'Pacific/Auckland', 'Pacific/Chatham',
  'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Africa/Casablanca', 'Antarctica/Troll',
];

test('ordinaryDay: June 15, unless a change is within 3 days', () => {
  assert.deepEqual(ordinaryDay(NY, 2026), { year: 2026, month: 6, day: 15 });
  // New York springs forward on Mar 8, so Mar 7 to Mar 10 are too close.
  assert.deepEqual(ordinaryDay(NY, 2026, { month: 3, day: 7 }), { year: 2026, month: 3, day: 11 });
  assert.deepEqual(ordinaryDay('Asia/Kolkata', 2026, { month: 3, day: 7 }), { year: 2026, month: 3, day: 7 });
});

test('instantsFor: the ordinary-day instants, with the UTC date in the label when it differs', () => {
  const shanghai = byKey(instantsFor('Asia/Shanghai', 2026));
  assert.equal(iso(shanghai.early.instant), '2026-06-14T16:30:00.000Z'); // the Dandy case
  assert.match(shanghai.early.label, /local 00:30 on 2026-06-15 \(UTC is still 2026-06-14\)/);
  const la = byKey(instantsFor('America/Los_Angeles', 2026));
  assert.equal(iso(la.late.instant), '2026-06-16T06:30:00.000Z');
  assert.match(la.late.label, /local 23:30 on 2026-06-15 \(UTC is already 2026-06-16\)/);

  const want = {
    noon: [12, 0, 0, 0],
    midnight: [0, 0, 0, 0],
    'before-midnight': [23, 59, 59, 999],
    early: [0, 30, 0, 0],
    late: [23, 30, 0, 0],
  };
  for (const zone of TEST_ZONES) {
    const found = byKey(instantsFor(zone, 2026));
    for (const [key, [hour, minute, second, ms]] of Object.entries(want)) {
      const s = found[key];
      assert.deepEqual(wallTime(s.instant, zone), { year: 2026, month: 6, day: 15, hour, minute, second, ms }, `${zone} ${key}`);
      assert.equal(s.wallKind, 'exact', `${zone} ${key}`);
      assert.equal(s.tick, key !== 'before-midnight', `${zone} ${key}`);
    }
  }
});

test('instantsFor: Kolkata has no change instants; New York has three per change', () => {
  assert.equal(instantsFor('Asia/Kolkata', 2026).filter((i) => i.category.startsWith('change-')).length, 0);
  const ny = byKey(instantsFor(NY, 2026));
  const cases = [
    ['gap-2026-03-08-evening-before', '2026-03-08T04:30:00.000Z', true, 'exact'], // 23:30 EST on Mar 7
    ['gap-2026-03-08-1ms-before', '2026-03-08T06:59:59.999Z', false, 'exact'],
    ['gap-2026-03-08-at', '2026-03-08T07:00:00.000Z', true, 'exact'], // 03:00 EDT
    ['overlap-2026-11-01-evening-before', '2026-11-01T03:30:00.000Z', true, 'exact'], // 23:30 EDT on Oct 31
    ['overlap-2026-11-01-1ms-before', '2026-11-01T05:59:59.999Z', false, 'overlap'], // 01:59:59.999 EDT, repeated
    ['overlap-2026-11-01-at', '2026-11-01T06:00:00.000Z', true, 'overlap'], // the second 01:00, EST
  ];
  for (const [key, instant, tick, wallKind] of cases) {
    assert.ok(ny[key], `missing ${key}`);
    assert.equal(iso(ny[key].instant), instant, key);
    assert.equal(ny[key].tick, tick, key);
    assert.equal(ny[key].wallKind, wallKind, key);
  }
  assert.match(ny['gap-2026-03-08-at'].label, /clocks jump forward 1 h \(gap\) on 2026-03-08/);
  assert.match(ny['overlap-2026-11-01-at'].label, /clocks go back 1 h \(overlap\) on 2026-11-01/);
});

test('instantsFor: properties that hold for every change in the test zones', () => {
  for (const zone of TEST_ZONES) {
    const list = instantsFor(zone, 2026);
    for (const change of transitions(zone, 2026)) {
      const label = `${zone} ${iso(change.at)}`;
      const mine = list.filter((i) => i.key.startsWith(change.kind) && i.category.startsWith('change-'));
      const evening = mine.find((i) => i.category === 'change-evening-before' && i.instant < change.at && i.instant + DAY > change.at);
      assert.ok(evening, `${label}: "24 h later" from the evening before must cross the change`);
      assert.equal(wallTime(evening.instant, zone).hour, 23, label);
      assert.ok(list.some((i) => i.category === 'change-1ms-before' && i.instant === change.at - 1 && !i.tick), label);
      assert.ok(list.some((i) => i.category === 'change-at' && i.instant === change.at && i.tick), label);
    }
    for (let k = 1; k < list.length; k++) assert.ok(list[k - 1].instant <= list[k].instant, `${zone}: in time order`);
    // wallKind always means what toInstant says about the wall time shown at the instant.
    for (const i of list) assert.equal(i.wallKind, toInstant(wallTime(i.instant, zone), zone).kind, `${zone} ${i.key}`);
    assert.equal(new Set(list.map((i) => i.key)).size, list.length, `${zone}: keys are unique`);
    // Only the two "1 ms before a boundary" instants run frozen.
    for (const i of list) assert.equal(i.tick, !['before-midnight', 'change-1ms-before'].includes(i.category), `${zone} ${i.key}`);
  }
});

test('instantsFor: calendar instants are the wall times their labels name', () => {
  const ny = byKey(instantsFor(NY, 2026));
  const want = {
    'month-end': { year: 2026, month: 1, day: 31, hour: 23, minute: 30 },
    'year-end': { year: 2026, month: 12, day: 31, hour: 23, minute: 30 },
    'new-year': { year: 2027, month: 1, day: 1, hour: 0, minute: 30 },
    'leap-day': { year: 2028, month: 2, day: 29, hour: 12, minute: 0 }, // the next leap year
  };
  for (const [key, wall] of Object.entries(want)) {
    assert.deepEqual(wallTime(ny[key].instant, NY), { ...wall, second: 0, ms: 0 }, key);
    assert.equal(ny[key].wallKind, 'exact', key);
  }
  // In a leap year, the leap day is in that year.
  assert.equal(wallTime(byKey(instantsFor('UTC', 2028))['leap-day'].instant, 'UTC').year, 2028);
});

test('instantsFor: calendar instants in a gap or overlap are kept, with an honest label', () => {
  // Khandyga jumped from 2003-12-31 23:59 to 2004-01-01 01:00, so 00:30 on New Year never happened.
  const khandyga = byKey(instantsFor('Asia/Khandyga', 2003))['new-year'];
  assert.equal(khandyga.wallKind, 'gap');
  assert.match(khandyga.label, /local 00:30 on 2004-01-01 doesn't exist \(clocks jumped\); the clock shows 2004-01-01 01:30/);
  // Kiritimati skipped Dec 31, 1994 entirely.
  const kiritimati = byKey(instantsFor('Pacific/Kiritimati', 1994))['year-end'];
  assert.equal(kiritimati.wallKind, 'gap');
  assert.equal(iso(kiritimati.instant), '1995-01-01T09:30:00.000Z');
  assert.match(kiritimati.label, /1994-12-31 doesn't exist .* the clock shows 1995-01-01 23:30/);
  // Dhaka's clocks went back at midnight on Dec 31, 2009, so 23:30 happened twice.
  const dhaka = byKey(instantsFor('Asia/Dhaka', 2009))['year-end'];
  assert.equal(dhaka.wallKind, 'overlap');
  assert.equal(iso(dhaka.instant), '2009-12-31T16:30:00.000Z');
  assert.match(dhaka.label, /happens twice; this is the first/);
});

test('instantsFor: change sizes are described exactly', () => {
  const apia = instantsFor('Pacific/Apia', 2011).find((i) => i.key === 'gap-2011-12-31-at');
  assert.match(apia.label, /clocks jump forward 24 h \(gap\)/); // Samoa skipped Dec 30, 2011
  const lordHowe = instantsFor('Australia/Lord_Howe', 2026).find((i) => i.key === 'gap-2026-10-04-at');
  assert.match(lordHowe.label, /clocks jump forward 30 min \(gap\)/);
  const ceuta = instantsFor('Africa/Ceuta', 1901).find((i) => i.key === 'gap-1901-01-01-at');
  assert.match(ceuta.label, /clocks jump forward 21 min 16 s \(gap\)/); // from local mean time
});

test('instantsFor and ordinaryDay: bad input throws', () => {
  assert.throws(() => instantsFor('Asia/Tokio', 2026), RangeError);
  assert.throws(() => instantsFor(undefined, 2026), TypeError);
  assert.throws(() => instantsFor('UTC', 2026.5), RangeError);
  assert.throws(() => instantsFor('UTC', '2026'), TypeError);
  assert.throws(() => ordinaryDay('UTC', 2026, { month: 2, day: 30 }), RangeError);
});

test('instantsFor: same results under the fake clock', () => {
  const before = instantsFor(NY, 2026);
  const uninstall = installClock({ now: Date.UTC(2000, 0, 1) });
  try {
    assert.deepEqual(instantsFor(NY, 2026), before);
  } finally {
    uninstall();
  }
});
