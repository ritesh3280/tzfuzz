import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wallTime, offsetMinutes, toInstant, transitions } from '../dist/tz.js';
import { installClock } from '../dist/clock/index.js';

const JAN = Date.UTC(2026, 0, 15, 12); // northern winter, southern summer
const JUL = Date.UTC(2026, 6, 15, 12); // northern summer, southern winter
const DAY = 86_400_000;
const LIMIT = 8.64e15 - 2 * DAY; // tz.ts keeps 2 days inside Date's range
const NY = 'America/New_York';
const iso = (t) => new Date(t).toISOString();

// Section 3's default zones plus two with unusual DST: Casablanca (Ramadan) and Troll (2 hours).
const TEST_ZONES = [
  'UTC', 'America/Los_Angeles', 'America/New_York', 'America/St_Johns', 'America/Sao_Paulo',
  'Europe/London', 'Europe/Berlin', 'Asia/Kolkata', 'Asia/Kathmandu', 'Asia/Shanghai',
  'Asia/Tokyo', 'Australia/Sydney', 'Australia/Lord_Howe', 'Pacific/Auckland', 'Pacific/Chatham',
  'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Africa/Casablanca', 'Antarctica/Troll',
];

// A fixed-seed random number generator, so a failure always reproduces.
function seededRandom(seed) {
  return () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
}

// Builds an instant without Date.UTC, which turns years 0-99 into 1900-1999.
function utc(year, month = 1, day = 1) {
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  return d.getTime();
}

// Runs fn with this process's zone switched, then puts the original back.
function inZone(zone, fn) {
  const original = process.env.TZ;
  process.env.TZ = zone;
  try {
    return fn();
  } finally {
    // Assigning undefined would set the string "undefined", so delete instead.
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
}

test('offsetMinutes: zones with one offset all year', () => {
  const fixed = {
    UTC: 0,
    'Asia/Kolkata': 330,
    'Asia/Kathmandu': 345,
    'Asia/Shanghai': 480,
    'Asia/Tokyo': 540,
    'Pacific/Kiritimati': 840,
    'Pacific/Pago_Pago': -660,
    'America/Sao_Paulo': -180,
  };
  for (const [zone, offset] of Object.entries(fixed)) {
    assert.equal(offsetMinutes(JAN, zone), offset, zone);
    assert.equal(offsetMinutes(JUL, zone), offset, zone);
  }
});

test('offsetMinutes: zones with DST have different offsets in January and July', () => {
  // [zone, January, July]. The southern hemisphere is on DST in January.
  const cases = [
    ['America/New_York', -300, -240],
    ['America/St_Johns', -210, -150],
    ['Europe/London', 0, 60],
    ['Australia/Sydney', 660, 600],
    ['Australia/Lord_Howe', 660, 630], // a 30-minute shift
    ['Pacific/Chatham', 825, 765],
  ];
  for (const [zone, jan, jul] of cases) {
    assert.equal(offsetMinutes(JAN, zone), jan, `${zone} in January`);
    assert.equal(offsetMinutes(JUL, zone), jul, `${zone} in July`);
  }
});

test('offsetMinutes has the opposite sign from getTimezoneOffset', () => {
  // getTimezoneOffset only knows this process's zone, so switch it to India for a moment.
  inZone('Asia/Kolkata', () => assert.equal(new Date(JAN).getTimezoneOffset(), -330));
  assert.equal(offsetMinutes(JAN, 'Asia/Kolkata'), 330);
});

test('offsetMinutes keeps sub-minute historical offsets that getTimezoneOffset truncates', () => {
  const t = Date.UTC(1971, 0, 1); // Monrovia was 44 min 30 s behind UTC until 1972
  assert.equal(offsetMinutes(t, 'Africa/Monrovia'), -44.5);
  inZone('Africa/Monrovia', () => assert.equal(new Date(t).getTimezoneOffset(), 44));
});

test('wallTime and offsetMinutes agree with Date, an independent implementation', () => {
  // Date's local getters compute wall times separately from Intl.formatToParts.
  const random = seededRandom(42);
  const ranges = [[utc(1900), utc(2100)], [-LIMIT, LIMIT]];
  for (const zone of TEST_ZONES) {
    inZone(zone, () => {
      for (const [from, to] of ranges) {
        for (let i = 0; i < 100; i++) {
          const t = Math.floor(from + random() * (to - from));
          const d = new Date(t);
          const local = {
            year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(),
            hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds(), ms: d.getMilliseconds(),
          };
          const label = `${zone} at ${t}`;
          assert.deepEqual(wallTime(t, zone), local, label);
          const localAsUtc = new Date(0);
          localAsUtc.setUTCFullYear(local.year, local.month - 1, local.day);
          localAsUtc.setUTCHours(local.hour, local.minute, local.second, local.ms);
          assert.equal(offsetMinutes(t, zone), (localAsUtc.getTime() - t) / 60000, label);
        }
      }
    });
  }
});

test('wallTime: the Dandy case, local 00:30 in Shanghai is still the previous day in UTC', () => {
  assert.deepEqual(wallTime(Date.UTC(2026, 2, 7, 16, 30), 'Asia/Shanghai'), {
    year: 2026,
    month: 3,
    day: 8,
    hour: 0,
    minute: 30,
    second: 0,
    ms: 0,
  });
});

test('wallTime: months are 1-12 and midnight is hour 0', () => {
  assert.equal(wallTime(Date.UTC(2026, 0, 1), 'UTC').month, 1);
  const newYearsEve = wallTime(Date.UTC(2026, 11, 31, 0, 0), 'UTC');
  assert.equal(newYearsEve.month, 12);
  assert.equal(newYearsEve.hour, 0);
});

test('wallTime: milliseconds come through, including before 1970', () => {
  assert.equal(wallTime(Date.UTC(2026, 2, 8, 7, 0, 5, 123), 'Asia/Kolkata').ms, 123);
  assert.deepEqual(wallTime(-1, 'UTC'), {
    year: 1969,
    month: 12,
    day: 31,
    hour: 23,
    minute: 59,
    second: 59,
    ms: 999,
  });
});

test('years 0-99 and years before 1 AD keep their numbers', () => {
  // en-US shows year 0 as "1 BC" and -50 as "51 BC"; Date.UTC would turn 50 into 1950.
  for (const year of [-50, 0, 1, 50, 99]) {
    assert.equal(wallTime(utc(year, 6, 1), 'UTC').year, year, `year ${year}`);
    assert.equal(offsetMinutes(utc(year, 6, 1), 'UTC'), 0, `year ${year}`);
  }
});

test('instants that are not numbers throw a TypeError instead of meaning "now"', () => {
  for (const value of [undefined, null, '5', new Date(JAN)]) {
    assert.throws(() => wallTime(value, 'UTC'), TypeError, String(value));
    assert.throws(() => offsetMinutes(value, 'UTC'), TypeError, String(value));
  }
});

test('fractional, non-finite and out-of-range instants throw a RangeError', () => {
  // A fraction used to give offsetMinutes(t + 0.5, 'UTC') = -0.0000083 instead of 0.
  for (const value of [JAN + 0.5, -0.5, NaN, Infinity, -Infinity, 8.64e15, -8.64e15, LIMIT + 1, -LIMIT - 1]) {
    assert.throws(() => wallTime(value, 'UTC'), RangeError, String(value));
    assert.throws(() => offsetMinutes(value, 'UTC'), RangeError, String(value));
  }
});

test('offsets stay correct at the edges of the allowed range', () => {
  // Without the margin these gave NaN and 285928601077 minutes.
  assert.equal(offsetMinutes(LIMIT, 'Pacific/Kiritimati'), 840);
  const farPast = offsetMinutes(-LIMIT, 'Pacific/Pago_Pago');
  assert.ok(Number.isFinite(farPast) && Math.abs(farPast) < 15 * 60, `got ${farPast}`);
});

test('under the fake clock, a missing instant still throws and real instants are unchanged', () => {
  const before = wallTime(JAN, 'Asia/Tokyo');
  const uninstall = installClock({ now: Date.UTC(2000, 0, 1), tick: false });
  try {
    // Section 1's Intl patch would otherwise turn the missing date into fake now.
    assert.throws(() => wallTime(undefined, 'Asia/Tokyo'), TypeError);
    assert.deepEqual(wallTime(JAN, 'Asia/Tokyo'), before);
  } finally {
    uninstall();
  }
});

test('unknown or missing zones throw instead of falling back', () => {
  assert.throws(() => wallTime(JAN, 'Asia/Tokio'), { name: 'RangeError', message: /"Asia\/Tokio"/ });
  assert.throws(() => offsetMinutes(JAN, 'Mars/Base'), RangeError);
  // Without the check this would quietly use this process's own zone.
  assert.throws(() => wallTime(JAN, undefined), TypeError);
});

// toInstant: wall time -> instant.

test('toInstant: an ordinary wall time is exact, and prefer makes no difference', () => {
  for (const prefer of ['compatible', 'earlier', 'later']) {
    const wall = { year: 2026, month: 3, day: 8, hour: 0, minute: 30 };
    assert.deepEqual(toInstant(wall, 'Asia/Kolkata', prefer), { instant: Date.UTC(2026, 2, 7, 19, 0), kind: 'exact' });
  }
});

test('toInstant: a New York gap and overlap with each prefer', () => {
  const gap = { year: 2026, month: 3, day: 8, hour: 2, minute: 30 }; // clocks jump from 02:00 to 03:00
  const overlap = { year: 2026, month: 11, day: 1, hour: 1, minute: 30 }; // clocks repeat 01:00-02:00
  const cases = [
    [gap, 'compatible', 'gap', '2026-03-08T07:30:00.000Z'], // 03:30 EDT
    [gap, 'later', 'gap', '2026-03-08T07:30:00.000Z'],
    [gap, 'earlier', 'gap', '2026-03-08T06:30:00.000Z'], // 01:30 EST
    [overlap, 'compatible', 'overlap', '2026-11-01T05:30:00.000Z'], // the first 01:30, EDT
    [overlap, 'earlier', 'overlap', '2026-11-01T05:30:00.000Z'],
    [overlap, 'later', 'overlap', '2026-11-01T06:30:00.000Z'], // the second 01:30, EST
  ];
  for (const [wall, prefer, kind, want] of cases) {
    const result = toInstant(wall, NY, prefer);
    assert.equal(result.kind, kind, `${wall.month}/${wall.day} ${prefer}`);
    assert.equal(iso(result.instant), want, `${wall.month}/${wall.day} ${prefer}`);
  }
});

test('toInstant: the exact edges of the New York gap and overlap, to the millisecond', () => {
  const at = (month, day, hour, minute = 0, second = 0, ms = 0) =>
    toInstant({ year: 2026, month, day, hour, minute, second, ms }, NY);
  const cases = [
    [at(3, 8, 1, 59, 59, 999), 'exact', '2026-03-08T06:59:59.999Z'],
    [at(3, 8, 2), 'gap', '2026-03-08T07:00:00.000Z'], // first missing millisecond
    [at(3, 8, 2, 59, 59, 999), 'gap', '2026-03-08T07:59:59.999Z'], // last missing millisecond
    [at(3, 8, 3), 'exact', '2026-03-08T07:00:00.000Z'],
    [at(11, 1, 0, 59, 59, 999), 'exact', '2026-11-01T04:59:59.999Z'],
    [at(11, 1, 1), 'overlap', '2026-11-01T05:00:00.000Z'],
    [at(11, 1, 1, 59, 59, 999), 'overlap', '2026-11-01T05:59:59.999Z'],
    [at(11, 1, 2), 'exact', '2026-11-01T07:00:00.000Z'],
  ];
  for (const [result, kind, want] of cases) {
    assert.equal(result.kind, kind, want);
    assert.equal(iso(result.instant), want);
  }
});

test('toInstant: unusual gaps and overlaps', () => {
  const cases = [
    // A 30-minute gap: 02:15 becomes 02:45.
    ['Australia/Lord_Howe', { year: 2026, month: 10, day: 4, hour: 2, minute: 15 }, 'compatible', 'gap', '2026-10-03T15:45:00.000Z'],
    // A 30-minute overlap.
    ['Australia/Lord_Howe', { year: 2026, month: 4, day: 5, hour: 1, minute: 45 }, 'earlier', 'overlap', '2026-04-04T14:45:00.000Z'],
    ['Australia/Lord_Howe', { year: 2026, month: 4, day: 5, hour: 1, minute: 45 }, 'later', 'overlap', '2026-04-04T15:15:00.000Z'],
    // Ramadan: Morocco's clocks go back in February, so this overlap is in "spring".
    ['Africa/Casablanca', { year: 2026, month: 2, day: 15, hour: 2, minute: 30 }, 'earlier', 'overlap', '2026-02-15T01:30:00.000Z'],
    ['Africa/Casablanca', { year: 2026, month: 2, day: 15, hour: 2, minute: 30 }, 'later', 'overlap', '2026-02-15T02:30:00.000Z'],
    // A 2-hour gap: 02:00 becomes 04:00, or 00:00 shifting back.
    ['Antarctica/Troll', { year: 2026, month: 3, day: 29, hour: 2 }, 'compatible', 'gap', '2026-03-29T02:00:00.000Z'],
    ['Antarctica/Troll', { year: 2026, month: 3, day: 29, hour: 2 }, 'earlier', 'gap', '2026-03-29T00:00:00.000Z'],
    // Samoa skipped Dec 30, 2011 entirely: noon that day becomes noon on Dec 31.
    ['Pacific/Apia', { year: 2011, month: 12, day: 30, hour: 12 }, 'compatible', 'gap', '2011-12-30T22:00:00.000Z'],
  ];
  for (const [zone, wall, prefer, kind, want] of cases) {
    const result = toInstant(wall, zone, prefer);
    assert.equal(result.kind, kind, `${zone} ${prefer}`);
    assert.equal(iso(result.instant), want, `${zone} ${prefer}`);
  }
  // What the clock shows at the shifted instants.
  assert.equal(wallTime(Date.parse('2026-10-03T15:45:00Z'), 'Australia/Lord_Howe').minute, 45);
  assert.equal(wallTime(Date.parse('2026-03-29T02:00:00Z'), 'Antarctica/Troll').hour, 4);
  assert.equal(wallTime(Date.parse('2011-12-30T22:00:00Z'), 'Pacific/Apia').day, 31);
});

test('toInstant is exact for historical offsets that include seconds', () => {
  // Blantyre was 2:10:18 ahead of UTC in 1900. This can't tell whole milliseconds from
  // minutes * 60000: that error (1e-9 ms) is below float resolution for any real instant.
  assert.deepEqual(toInstant({ year: 1900, month: 6, day: 1, hour: 12 }, 'Africa/Blantyre'), {
    instant: Date.UTC(1900, 5, 1, 9, 49, 42),
    kind: 'exact',
  });
});

test('toInstant: wall times that are not real throw a RangeError', () => {
  const day = { year: 2026, month: 3, day: 8 };
  const bad = [
    { year: 2026, month: 2, day: 30 },
    { year: 2026, month: 2, day: 29 }, // 2026 isn't a leap year
    { year: 2026, month: 0, day: 1 },
    { year: 2026, month: 13, day: 1 },
    { ...day, hour: 24 },
    { ...day, hour: -1 },
    { ...day, minute: 60 },
    { ...day, second: 60 }, // JavaScript has no leap seconds
    { ...day, ms: 1000 },
    { ...day, hour: 1.5 },
    { ...day, hour: NaN },
  ];
  for (const wall of bad) {
    assert.throws(() => toInstant(wall, 'UTC'), RangeError, JSON.stringify(wall));
  }
  // Checked by message too: without the range check these would still throw, but later and unclearly.
  for (const wall of [{ year: 275760, month: 9, day: 12 }, { year: 300000, month: 1, day: 1 }]) {
    assert.throws(() => toInstant(wall, 'UTC'), { name: 'RangeError', message: /outside the supported range/ }, JSON.stringify(wall));
  }
  assert.equal(toInstant({ year: 2028, month: 2, day: 29 }, 'UTC').kind, 'exact'); // a real leap day
  assert.equal(toInstant({ year: 275760, month: 9, day: 1 }, 'UTC').kind, 'exact'); // still inside
});

test('toInstant: missing or non-number fields throw a TypeError', () => {
  const bad = [
    undefined,
    null,
    '2026-03-08',
    new Date(JAN),
    { year: 2026, month: 3 },
    { year: '2026', month: 3, day: 8 },
    { year: 2026, month: 3, day: 8, hour: null },
  ];
  for (const wall of bad) {
    assert.throws(() => toInstant(wall, 'UTC'), TypeError, String(wall));
  }
});

test('toInstant: optional fields default to 0, odd years work, and a Wall from wallTime fits', () => {
  assert.equal(toInstant({ year: 2026, month: 3, day: 8 }, 'UTC').instant, Date.UTC(2026, 2, 8));
  assert.equal(toInstant({ year: 2026, month: 3, day: 8, hour: undefined }, 'UTC').instant, Date.UTC(2026, 2, 8));
  for (const year of [-50, 0, 50]) {
    assert.equal(toInstant({ year, month: 6, day: 1 }, 'UTC').instant, utc(year, 6, 1), `year ${year}`);
  }
  const t = Date.UTC(2026, 2, 8, 7, 0, 5, 123);
  assert.equal(toInstant(wallTime(t, NY), NY).instant, t);
});

test('toInstant: a misspelled prefer or a bad zone throws', () => {
  assert.throws(() => toInstant({ year: 2026, month: 3, day: 8 }, 'UTC', 'earliest'), RangeError);
  assert.throws(() => toInstant({ year: 2026, month: 3, day: 8 }, 'Asia/Tokio'), RangeError);
});

test('toInstant: same answers under the fake clock', () => {
  const wall = { year: 2026, month: 11, day: 1, hour: 1, minute: 30 };
  const both = () => [toInstant(wall, NY, 'earlier'), toInstant(wall, NY, 'later')];
  const before = both();
  const uninstall = installClock({ now: Date.UTC(2000, 0, 1) });
  try {
    assert.deepEqual(both(), before);
  } finally {
    uninstall();
  }
});

test('toInstant(wallTime(t)) gives back t, through 2026 and across the full range', () => {
  const random = seededRandom(7);
  const far = LIMIT - 2 * DAY; // toInstant needs a day of room on each side of the wall time
  for (const zone of TEST_ZONES) {
    const instants = [];
    for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += 12 * 3_600_000 + 7) instants.push(t);
    for (let i = 0; i < 50; i++) instants.push(Math.floor(-far + random() * 2 * far));
    for (const t of instants) {
      const wall = wallTime(t, zone);
      const earlier = toInstant(wall, zone, 'earlier');
      const later = toInstant(wall, zone, 'later');
      const label = `${zone} at ${t}`;
      // A wall time that actually happened can't be in a gap.
      assert.notEqual(earlier.kind, 'gap', label);
      assert.ok(earlier.instant === t || later.instant === t, label);
    }
  }
});

// transitions: when a zone's offset changes.

// [at, offsetBefore, offsetAfter, kind], so expected values fit on one line.
const brief = (list) => list.map((t) => [iso(t.at), t.offsetBefore, t.offsetAfter, t.kind]);

test('transitions: known changes, including unusual ones', () => {
  const cases = [
    ['America/New_York', 2026, [['2026-03-08T07:00:00.000Z', -300, -240, 'gap'], ['2026-11-01T06:00:00.000Z', -240, -300, 'overlap']]],
    // Southern hemisphere: clocks go back in April and forward in October.
    ['Australia/Sydney', 2026, [['2026-04-04T16:00:00.000Z', 660, 600, 'overlap'], ['2026-10-03T16:00:00.000Z', 600, 660, 'gap']]],
    ['Australia/Lord_Howe', 2026, [['2026-04-04T15:00:00.000Z', 660, 630, 'overlap'], ['2026-10-03T15:30:00.000Z', 630, 660, 'gap']]],
    ['America/St_Johns', 2026, [['2026-03-08T05:30:00.000Z', -210, -150, 'gap'], ['2026-11-01T04:30:00.000Z', -150, -210, 'overlap']]],
    ['Pacific/Chatham', 2026, [['2026-04-04T14:00:00.000Z', 825, 765, 'overlap'], ['2026-09-26T14:00:00.000Z', 765, 825, 'gap']]],
    ['Antarctica/Troll', 2026, [['2026-03-29T01:00:00.000Z', 0, 120, 'gap'], ['2026-10-25T01:00:00.000Z', 120, 0, 'overlap']]],
    // Samoa crossed the date line, skipping Dec 30, 2011.
    ['Pacific/Apia', 2011, [
      ['2011-04-02T14:00:00.000Z', -600, -660, 'overlap'],
      ['2011-09-24T14:00:00.000Z', -660, -600, 'gap'],
      ['2011-12-30T10:00:00.000Z', -600, 840, 'gap'],
    ]],
    ['Pacific/Kiritimati', 1994, [['1994-12-31T10:00:00.000Z', -600, 840, 'gap']]],
    ['Asia/Kolkata', 2026, []],
    ['Pacific/Kiritimati', 2026, []],
    ['UTC', 2026, []],
  ];
  for (const [zone, year, want] of cases) {
    assert.deepEqual(brief(transitions(zone, year)), want, `${zone} ${year}`);
  }
  // Morocco's Ramadan changes: clocks go back in February and forward again in March. Only
  // the first two: Morocco moved to permanent +00 on 2026-09-20 (tzdata 2026c), so newer tzdata
  // has a third change that older tzdata lacks.
  assert.deepEqual(brief(transitions('Africa/Casablanca', 2026)).slice(0, 2), [
    ['2026-02-15T02:00:00.000Z', 60, 0, 'overlap'],
    ['2026-03-22T02:00:00.000Z', 0, 60, 'gap'],
  ]);
});

test('transitions: at is the first millisecond of the new offset', () => {
  for (const zone of TEST_ZONES) {
    for (const t of transitions(zone, 2026)) {
      assert.equal(offsetMinutes(t.at - 1, zone), t.offsetBefore, `${zone} ${iso(t.at)}`);
      assert.equal(offsetMinutes(t.at, zone), t.offsetAfter, `${zone} ${iso(t.at)}`);
    }
  }
});

test('transitions: a change at exactly Jan 1 00:00Z belongs to that year only', () => {
  // Ceuta moved from local mean time (-0:21:16) to UTC at 1901-01-01T00:00Z. A scan starting
  // at Jan 1 instead of 1 ms before would never see it.
  const newYear = Date.UTC(1901, 0, 1);
  assert.deepEqual(transitions('Africa/Ceuta', 1901).find((t) => t.at === newYear), {
    at: newYear,
    offsetBefore: -1276 / 60,
    offsetAfter: 0,
    kind: 'gap',
  });
  assert.ok(!transitions('Africa/Ceuta', 1900).some((t) => t.at === newYear));
});

test('transitions: years are UTC years', () => {
  // Khandyga's clocks went from 2003-12-31 23:59 to 2004-01-01 01:00, at 15:00 UTC on Dec 31.
  const at = Date.UTC(2003, 11, 31, 15);
  assert.deepEqual(transitions('Asia/Khandyga', 2003).find((t) => t.at === at), {
    at,
    offsetBefore: 540,
    offsetAfter: 600,
    kind: 'gap',
  });
  assert.ok(!transitions('Asia/Khandyga', 2004).some((t) => t.at === at));
});

test('transitions agree with Date, checked on a 1-hour grid', () => {
  // Date's local getters are an independent source of offsets. On every hour of the year,
  // Date's offset must change exactly as often as transitions() says, at the instants it says.
  const dateOffsetMinutes = (t) => {
    const d = new Date(t);
    const local = new Date(0);
    local.setUTCFullYear(d.getFullYear(), d.getMonth(), d.getDate());
    local.setUTCHours(d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
    return (local.getTime() - t) / 60000;
  };
  for (const zone of TEST_ZONES) {
    inZone(zone, () => {
      for (const year of [1975, 2026]) {
        const found = transitions(zone, year);
        for (const t of found) {
          assert.equal(dateOffsetMinutes(t.at - 1), t.offsetBefore, `${zone} ${iso(t.at)}`);
          assert.equal(dateOffsetMinutes(t.at), t.offsetAfter, `${zone} ${iso(t.at)}`);
        }
        const last = utc(year + 1) - 1;
        let t = utc(year) - 1;
        let previous = dateOffsetMinutes(t);
        let changes = 0;
        while (t < last) {
          t = Math.min(t + 3_600_000, last);
          const offset = dateOffsetMinutes(t);
          if (offset !== previous) changes++;
          previous = offset;
        }
        assert.equal(changes, found.length, `${zone} ${year}`);
      }
    });
  }
});

test('transitions: kind matches what toInstant says about a wall time inside the change', () => {
  for (const zone of TEST_ZONES) {
    for (const t of transitions(zone, 2026)) {
      // The first wall time that is skipped (gap) or repeated (overlap), read as UTC.
      const inside = new Date(t.at + Math.min(t.offsetBefore, t.offsetAfter) * 60000);
      const wall = {
        year: inside.getUTCFullYear(), month: inside.getUTCMonth() + 1, day: inside.getUTCDate(),
        hour: inside.getUTCHours(), minute: inside.getUTCMinutes(),
      };
      assert.equal(toInstant(wall, zone).kind, t.kind, `${zone} ${iso(t.at)}`);
    }
  }
});

test('toInstant(wallTime(t)) gives back t around every 2026 transition', () => {
  const H = 3_600_000;
  for (const zone of TEST_ZONES) {
    for (const tr of transitions(zone, 2026)) {
      // The edges themselves, then every minute (plus 7 ms, so seconds and ms vary) for 2 h either side.
      const instants = [tr.at - 1, tr.at, tr.at + 1];
      for (let t = tr.at - 2 * H; t <= tr.at + 2 * H; t += 60_007) instants.push(t);
      for (const t of instants) {
        const wall = wallTime(t, zone);
        const earlier = toInstant(wall, zone, 'earlier');
        const later = toInstant(wall, zone, 'later');
        const label = `${zone} at ${iso(t)}`;
        assert.notEqual(earlier.kind, 'gap', label);
        assert.ok(earlier.instant === t || later.instant === t, label);
      }
    }
  }
});

test('transitions: bad years throw instead of returning []', () => {
  for (const year of ['2026', undefined, null]) {
    assert.throws(() => transitions('UTC', year), TypeError, String(year));
  }
  for (const year of [2026.5, NaN, Infinity, 275760, -271821]) {
    assert.throws(() => transitions('UTC', year), RangeError, String(year));
  }
  assert.deepEqual(transitions('UTC', 275759), []);
  assert.deepEqual(transitions('UTC', -271820), []);
});

test('transitions: a bad zone throws, and the fake clock changes nothing', () => {
  assert.throws(() => transitions('Asia/Tokio', 2026), RangeError);
  assert.throws(() => transitions(undefined, 2026), TypeError);
  const before = transitions(NY, 2026);
  const uninstall = installClock({ now: Date.UTC(2000, 0, 1) });
  try {
    assert.deepEqual(transitions(NY, 2026), before);
  } finally {
    uninstall();
  }
});
