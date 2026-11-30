import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wallTime, offsetMinutes } from '../dist/tz.js';
import { installClock } from '../dist/clock/index.js';

const JAN = Date.UTC(2026, 0, 15, 12); // northern winter, southern summer
const JUL = Date.UTC(2026, 6, 15, 12); // northern summer, southern winter
const LIMIT = 8.64e15 - 2 * 86_400_000; // tz.ts keeps 2 days inside Date's range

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
  const zones = [
    'UTC', 'America/Los_Angeles', 'America/New_York', 'America/St_Johns', 'America/Sao_Paulo',
    'Europe/London', 'Europe/Berlin', 'Asia/Kolkata', 'Asia/Kathmandu', 'Asia/Shanghai',
    'Asia/Tokyo', 'Australia/Sydney', 'Australia/Lord_Howe', 'Pacific/Auckland', 'Pacific/Chatham',
    'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Africa/Casablanca', 'Antarctica/Troll',
  ];
  let seed = 42; // fixed seed, so a failure always reproduces
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const ranges = [[utc(1900), utc(2100)], [-LIMIT, LIMIT]];
  for (const zone of zones) {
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
