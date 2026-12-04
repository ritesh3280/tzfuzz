import { existsSync, readFileSync } from 'node:fs';

export const HOME_ZONE = 'America/New_York';

const FIVE_ZONES = ['UTC', 'America/Los_Angeles', 'Asia/Kolkata', 'Asia/Tokyo', 'Pacific/Auckland'];

const TWENTY_FOUR_ZONES = [
  'UTC',
  'America/Anchorage',
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Halifax',
  'America/St_Johns',
  'America/Sao_Paulo',
  'Atlantic/Azores',
  'Europe/London',
  'Europe/Berlin',
  'Africa/Cairo',
  'Europe/Moscow',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Kathmandu',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Australia/Adelaide',
  'Australia/Lord_Howe',
  'Pacific/Auckland',
  'Pacific/Kiritimati',
  'Pacific/Pago_Pago',
];

export const FAKE_MOMENTS = [
  ['America/Los_Angeles', '2026-06-15 23:30:00'],
  ['America/New_York', '2026-06-15 23:30:00'],
  ['Europe/London', '2026-06-15 00:30:00'],
  ['Asia/Kolkata', '2026-06-15 00:30:00'],
  ['Asia/Tokyo', '2026-06-15 00:30:00'],
  ['Pacific/Auckland', '2026-06-15 00:30:00'],
  ['UTC', '2026-01-31 12:00:00'],
  ['Europe/Berlin', '2026-03-31 12:00:00'],
  ['America/Los_Angeles', '2026-01-31 23:30:00'],
  ['Asia/Tokyo', '2026-03-01 00:30:00'],
  ['America/Los_Angeles', '2026-12-31 23:30:00'],
  ['Asia/Tokyo', '2027-01-01 00:30:00'],
  ['Pacific/Kiritimati', '2027-01-01 00:30:00'],
  ['Pacific/Pago_Pago', '2026-12-31 23:30:00'],
  ['UTC', '2028-02-29 12:00:00'],
  ['America/New_York', '2028-02-28 23:30:00'],
  ['America/New_York', '2026-03-07 12:00:00'],
  ['America/New_York', '2026-03-08 01:59:00'],
  ['America/New_York', '2026-10-31 12:00:00'],
  ['Europe/London', '2026-03-28 12:00:00'],
  ['Europe/London', '2026-10-24 12:00:00'],
  ['Australia/Sydney', '2026-04-04 12:00:00'],
  ['Australia/Sydney', '2026-10-03 12:00:00'],
  ['Australia/Lord_Howe', '2026-10-03 12:00:00'],
];

const zoneConfig = (zone) => ({ key: zone, environment: { TZ: zone } });

export const fakeMomentConfig =
  (library) =>
  ([zone, moment]) => ({
    key: `${zone}@${moment}`,
    environment: { TZ: zone, LD_PRELOAD: library, FAKETIME: `@${moment}`, FAKETIME_DONT_RESET: '1', FAKETIME_DONT_FAKE_MONOTONIC: '1' },
  });

export const MATRIX_METHODS = {
  utc: () => [zoneConfig('UTC')],
  matrix5: () => FIVE_ZONES.map(zoneConfig),
  matrix24: () => TWENTY_FOUR_ZONES.map(zoneConfig),
  faketime24: (library) => FAKE_MOMENTS.map(fakeMomentConfig(library)),
};

export const METHOD_LABELS = {
  utc: 'TZ=UTC',
  matrix5: '5-zone matrix, real time',
  matrix24: '24-zone matrix, real time',
  faketime24: '24 chosen zone and instant pairs (libfaketime)',
  'tzfuzz-quick': 'tzfuzz quick',
  'tzfuzz-standard': 'tzfuzz standard',
};

export const METHOD_NAMES = Object.keys(METHOD_LABELS);

export function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

export const rowKey = (row) => `${row.mutant}|${row.method}`;

export function newFailures(failed, controlFailed) {
  const known = new Set(controlFailed);
  return failed.filter((id) => !known.has(id));
}

export function wilson(successes, total, z = 1.96) {
  if (total === 0) return { low: 0, high: 0 };
  const proportion = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = proportion + (z * z) / (2 * total);
  const margin = z * Math.sqrt((proportion * (1 - proportion) + (z * z) / (4 * total)) / total);
  return { low: (centre - margin) / denominator, high: (centre + margin) / denominator };
}

function logChoose(n, k) {
  let total = 0;
  for (let index = 1; index <= k; index += 1) total += Math.log((n - k + index) / index);
  return total;
}

export function mcnemarExactP(onlyFirst, onlySecond) {
  const discordant = onlyFirst + onlySecond;
  if (discordant === 0) return 1;
  const smaller = Math.min(onlyFirst, onlySecond);
  let tail = 0;
  for (let index = 0; index <= smaller; index += 1) tail += Math.exp(logChoose(discordant, index) - discordant * Math.LN2);
  return Math.min(1, 2 * tail);
}

export function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled(items, random) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}
