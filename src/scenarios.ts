import { offsetMinutes, toInstant, transitions, wallTime, type Transition, type Wall } from './tz.js';

/** Which kind of edge case a scenario is. Presets and the CLI pick scenarios by category. */
export type Category =
  | 'noon'
  | 'midnight'
  | 'before-midnight'
  | 'early'
  | 'late'
  | 'change-evening-before'
  | 'change-1ms-before'
  | 'change-at'
  | 'month-end'
  | 'year-end'
  | 'new-year'
  | 'leap-day';

/** One edge-case instant in one zone. */
export interface ZoneInstant {
  /** Unique within the zone, for example `early` or `gap-2026-03-08-evening-before`. */
  key: string;
  category: Category;
  instant: number;
  /** false: run with a frozen clock (TZFUZZ_TICK=0), because the instant is 1 ms before a boundary. */
  tick: boolean;
  /** What toInstant says about the wall time shown at `instant`. */
  wallKind: 'exact' | 'gap' | 'overlap';
  label: string;
}

export interface Day {
  year: number;
  month: number;
  day: number;
}

const DAY = 86_400_000;

const pad = (n: number, width = 2) => String(n).padStart(width, '0');
const dateText = (d: Day) => `${d.year}-${pad(d.month)}-${pad(d.day)}`;
const timeText = (w: Pick<Wall, 'hour' | 'minute'>) => `${pad(w.hour)}:${pad(w.minute)}`;
const dayOf = (w: Day): Day => ({ year: w.year, month: w.month, day: w.day });

/** The calendar day `delta` days after `d`. setUTCFullYear, not Date.UTC, which maps years 0-99 to 1900-1999. */
function addDays(d: Day, delta: number): Day {
  const date = new Date(0);
  date.setUTCFullYear(d.year, d.month - 1, d.day + delta);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

const dayNumber = (d: Day) => d.year * 10000 + d.month * 100 + d.day;

function utcDay(instant: number): Day {
  const d = new Date(instant);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** " (UTC is still 2026-06-14)" when the UTC date differs from the local date: the Dandy bug lives there. */
function utcNote(instant: number, local: Day): string {
  const utc = utcDay(instant);
  if (dayNumber(utc) < dayNumber(local)) return ` (UTC is still ${dateText(utc)})`;
  if (dayNumber(utc) > dayNumber(local)) return ` (UTC is already ${dateText(utc)})`;
  return '';
}

function durationText(minutes: number): string {
  const seconds = Math.round(Math.abs(minutes) * 60);
  const parts: [number, string][] = [
    [Math.floor(seconds / 3600), 'h'],
    [Math.floor((seconds % 3600) / 60), 'min'],
    [seconds % 60, 's'],
  ];
  return parts
    .filter(([n]) => n !== 0)
    .map(([n, unit]) => `${n} ${unit}`)
    .join(' ');
}

/** "clocks jump forward 1 h (gap)" or "clocks go back 30 min (overlap)". */
function changeText(change: Transition): string {
  const size = durationText(change.offsetAfter - change.offsetBefore);
  return change.kind === 'gap' ? `clocks jump forward ${size} (gap)` : `clocks go back ${size} (overlap)`;
}

/**
 * Describes asking for local `time` on `day`, honestly: a wall time can be skipped (gap) or
 * happen twice (overlap), and a future tzdata can put a calendar instant in either.
 */
function wallLabel(day: Day, time: string, result: { instant: number; kind: string }, zone: string): string {
  const asked = `local ${time} on ${dateText(day)}`;
  if (result.kind === 'gap') {
    const shown = wallTime(result.instant, zone);
    return `${asked} doesn't exist (clocks jumped); the clock shows ${dateText(shown)} ${timeText(shown)}`;
  }
  if (result.kind === 'overlap') return `${asked} happens twice; this is the first${utcNote(result.instant, day)}`;
  return `${asked}${utcNote(result.instant, day)}`;
}

/** The wall-time kind at an instant: is the time the clock shows there skipped, repeated or normal? */
const wallKindAt = (instant: number, zone: string) => toInstant(wallTime(instant, zone), zone).kind;

// The search for an ordinary day gives up after this many days rather than loop forever.
const MAX_SHIFT_DAYS = 60;

function findOrdinaryDay(zone: string, year: number, from: Pick<Day, 'month' | 'day'>, changes: Transition[]): Day {
  let day: Day = { year, month: from.month, day: from.day };
  for (let i = 0; i <= MAX_SHIFT_DAYS; i++) {
    const noon = toInstant({ ...day, hour: 12 }, zone).instant; // also rejects an impossible `from`
    if (!changes.some((change) => Math.abs(change.at - noon) <= 3 * DAY)) return day;
    day = addDays(day, 1);
  }
  throw new Error(`tzfuzz: no day without an offset change within 3 days in ${zone}, ${MAX_SHIFT_DAYS} days after ${dateText({ year, ...from })}`);
}

/**
 * A day in `year` that is at least 3 days from any offset change in `zone`, so that "now",
 * "tomorrow" and "yesterday" are all normal there. Starts at `from` (June 15) and moves forward.
 */
export function ordinaryDay(zone: string, year: number, from: Pick<Day, 'month' | 'day'> = { month: 6, day: 15 }): Day {
  return findOrdinaryDay(zone, year, from, transitions(zone, year));
}

/** The latest local 23:30 before a change, so that "24 hours later" lands after it. */
function eveningBefore(change: Transition, zone: string) {
  let day = dayOf(wallTime(change.at - 1, zone));
  let result = toInstant({ ...day, hour: 23, minute: 30 }, zone);
  if (result.instant >= change.at) {
    day = addDays(day, -1);
    result = toInstant({ ...day, hour: 23, minute: 30 }, zone);
  }
  return { day, result };
}

const isLeapYear = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** Every edge-case instant for `zone` in the UTC year `year`, in time order. */
export function instantsFor(zone: string, year: number): ZoneInstant[] {
  const changes = transitions(zone, year); // also checks zone and year
  const found: ZoneInstant[] = [];

  // On an ordinary day. These are exact by construction, so anything else is a bug here.
  const day = findOrdinaryDay(zone, year, { month: 6, day: 15 }, changes);
  const onDay = (category: Category, hour: number, minute: number, second: number, ms: number, tick: boolean, note = '') => {
    const result = toInstant({ ...day, hour, minute, second, ms }, zone);
    if (result.kind !== 'exact') {
      throw new Error(`tzfuzz: bug: ${category} on ordinary day ${dateText(day)} in ${zone} is a ${result.kind}`);
    }
    const time = second || ms ? `${pad(hour)}:${pad(minute)}:${pad(second)}.${pad(ms, 3)}` : `${pad(hour)}:${pad(minute)}`;
    found.push({ key: category, category, instant: result.instant, tick, wallKind: 'exact', label: `${wallLabel(day, time, result, zone)}${note}` });
  };
  onDay('noon', 12, 0, 0, 0, true, ', an ordinary day (the control)');
  onDay('midnight', 0, 0, 0, 0, true);
  // Frozen: a ticking clock would be past midnight by the time the test runs.
  onDay('before-midnight', 23, 59, 59, 999, false, ', 1 ms before the date changes');
  onDay('early', 0, 30, 0, 0, true);
  onDay('late', 23, 30, 0, 0, true);

  for (const change of changes) {
    const changeDay = dateText(dayOf(wallTime(change.at, zone)));
    const what = `${changeText(change)} on ${changeDay}`;
    const prefix = `${change.kind}-${changeDay}`;
    const evening = eveningBefore(change, zone);
    found.push({
      key: `${prefix}-evening-before`,
      category: 'change-evening-before',
      instant: evening.result.instant,
      tick: true,
      wallKind: evening.result.kind,
      label: `${wallLabel(evening.day, '23:30', evening.result, zone)}, the evening before ${what}`,
    });
    // Frozen: a ticking clock would cross the change before the test runs.
    found.push({
      key: `${prefix}-1ms-before`,
      category: 'change-1ms-before',
      instant: change.at - 1,
      tick: false,
      wallKind: wallKindAt(change.at - 1, zone),
      label: `1 ms before ${what}`,
    });
    found.push({
      key: `${prefix}-at`,
      category: 'change-at',
      instant: change.at,
      tick: true,
      wallKind: wallKindAt(change.at, zone),
      label: `the moment ${what}`,
    });
  }

  // Calendar edges. Kept even when a gap or overlap moves them: those are the interesting cases.
  const calendar = (category: Category, on: Day, hour: number, minute: number, note: string) => {
    const result = toInstant({ ...on, hour, minute }, zone);
    found.push({
      key: category,
      category,
      instant: result.instant,
      tick: true,
      wallKind: result.kind,
      label: `${wallLabel(on, timeText({ hour, minute }), result, zone)}, ${note}`,
    });
  };
  calendar('month-end', { year, month: 1, day: 31 }, 23, 30, 'the end of a month');
  calendar('year-end', { year, month: 12, day: 31 }, 23, 30, 'the end of the year');
  calendar('new-year', { year: year + 1, month: 1, day: 1 }, 0, 30, 'just after New Year');
  let leapYear = year;
  while (!isLeapYear(leapYear)) leapYear++;
  calendar('leap-day', { year: leapYear, month: 2, day: 29 }, 12, 0, 'a leap day');

  return found.sort((a, b) => a.instant - b.instant);
}

/** The default zones, each picked for a reason. */
export const DEFAULT_ZONES: readonly string[] = [
  'UTC', // the control: no offset, never changes
  'America/Los_Angeles', // US rules, 8 h behind UTC
  'America/New_York', // US rules, 5 h behind UTC
  'America/St_Johns', // a half-hour offset behind UTC (-3:30)
  'America/Sao_Paulo', // behind UTC, no DST since 2019
  'Europe/London', // EU rules, at UTC in winter
  'Europe/Berlin', // EU rules, ahead of UTC
  'Asia/Kolkata', // a half-hour offset ahead (+5:30), no DST
  'Asia/Kathmandu', // a quarter-hour offset (+5:45)
  'Asia/Shanghai', // +8, no DST: the Dandy bug
  'Asia/Tokyo', // +9, no DST
  'Australia/Sydney', // southern hemisphere, so DST is the other way round
  'Australia/Lord_Howe', // DST that shifts by only 30 minutes
  'Pacific/Auckland', // southern hemisphere, +13 in summer
  'Pacific/Chatham', // +12:45 and +13:45
  'Pacific/Kiritimati', // +14, the furthest ahead
  'Pacific/Pago_Pago', // -11, nearly the furthest behind
];

/** The quick preset's zones: one for each way a zone can be unusual. */
export const QUICK_ZONES: readonly string[] = [
  'UTC', // the control
  'America/Los_Angeles', // behind UTC, with DST
  'America/St_Johns', // a half-hour offset, behind
  'Asia/Kolkata', // a half-hour offset, ahead
  'Asia/Shanghai', // the Dandy bug
  'Australia/Sydney', // southern hemisphere
  'Pacific/Kiritimati', // the furthest ahead
  'Pacific/Pago_Pago', // the furthest behind
];

// Standard gives change scenarios to one zone per shape of change: US rules behind UTC,
// EU rules at UTC, the southern hemisphere, and a 30-minute shift.
const REPRESENTATIVE_CHANGE_ZONES: readonly string[] = [
  'America/New_York',
  'Europe/London',
  'Australia/Sydney',
  'Australia/Lord_Howe',
];

/** Every category, for checking input and for the CLI. */
export const CATEGORIES: readonly Category[] = [
  'noon', 'midnight', 'before-midnight', 'early', 'late',
  'change-evening-before', 'change-1ms-before', 'change-at',
  'month-end', 'year-end', 'new-year', 'leap-day',
];
const DAILY: readonly Category[] = ['noon', 'early', 'late'];
const CALENDAR: readonly Category[] = ['month-end', 'year-end', 'new-year', 'leap-day'];

export type Preset = 'quick' | 'standard' | 'deep';
const PRESETS: readonly Preset[] = ['quick', 'standard', 'deep'];

/** One run: TZ is set to `zone`, and the fake clock to `instant` (frozen when `tick` is false). */
export interface Scenario extends ZoneInstant {
  /** `zone@key`, for example `Asia/Shanghai@early`. `@` appears in neither part. */
  id: string;
  zone: string;
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The zones whose calendar edges are most likely to fall on a different UTC date: the zone
 * furthest ahead of UTC, the one furthest behind, then the furthest from UTC of the rest, by
 * offset on Jan 1 with ties broken by name. With fewer than 3 zones, all of them. Ranking only
 * by distance from UTC would pick three zones ahead of it.
 */
export function extremeZones(zones: readonly string[], year: number): string[] {
  const jan1 = new Date(0);
  jan1.setUTCFullYear(year, 0, 1); // not Date.UTC, which turns years 0-99 into 1900-1999
  const entries = [...new Set(zones)].map((zone) => ({ zone, offset: offsetMinutes(jan1.getTime(), zone) }));
  if (entries.length === 0) return [];
  entries.sort((a, b) => b.offset - a.offset || byName(a.zone, b.zone));
  const ahead = entries[0];
  const behind = entries[entries.length - 1];
  const rest = entries
    .filter((e) => e !== ahead && e !== behind)
    .sort((a, b) => Math.abs(b.offset) - Math.abs(a.offset) || byName(a.zone, b.zone));
  return [...new Set([ahead.zone, behind.zone, ...rest.slice(0, 1).map((e) => e.zone)])];
}

/** A non-empty array, without repeats. */
function checkedList<T>(name: string, value: readonly T[]): T[] {
  if (!Array.isArray(value)) throw new TypeError(`tzfuzz: ${name} must be an array, got ${typeof value}`);
  if (value.length === 0) throw new RangeError(`tzfuzz: ${name} must not be empty`);
  return [...new Set(value)];
}

export interface BuildOptions {
  preset?: Preset;
  /** Replaces the preset's zone list. The preset still decides which categories each zone gets. */
  zones?: readonly string[];
  /** Exactly these categories, for every zone, instead of the preset's choice. */
  categories?: readonly Category[];
  year: number;
}

/**
 * The scenarios to run, zone by zone in list order, then in time order.
 * - `quick`: QUICK_ZONES × noon, early and late (24 in 2026).
 * - `standard` (default): DEFAULT_ZONES × noon, early and late, plus every change scenario for
 *   four representative zones and the calendar edges for the three extreme zones (87 in 2026).
 * - `deep`: every scenario for every default zone (207 in 2026).
 * `zones` replaces the zone list and the preset still decides the categories: quick gives noon,
 * early and late, deep gives everything, and standard gives every named zone its change scenarios.
 * Throws instead of returning nothing, because an empty sweep would look like a pass.
 */
export function buildScenarios(
  // The default lets a call with no options report the real problem: the year is missing.
  { preset = 'standard', zones, categories, year }: BuildOptions = {} as BuildOptions,
): Scenario[] {
  if (!PRESETS.includes(preset)) {
    throw new RangeError(`tzfuzz: preset must be quick, standard or deep, got ${String(preset)}`);
  }
  const zoneList = zones === undefined ? [...(preset === 'quick' ? QUICK_ZONES : DEFAULT_ZONES)] : checkedList('zones', zones);
  const chosen = categories === undefined ? undefined : checkedList('categories', categories);
  for (const category of chosen ?? []) {
    if (!CATEGORIES.includes(category)) {
      throw new RangeError(`tzfuzz: unknown category ${JSON.stringify(category)}, expected one of: ${CATEGORIES.join(', ')}`);
    }
  }

  // Every zone first, which also checks each zone and the year before anything else happens.
  const perZone = zoneList.map((zone) => ({ zone, instants: instantsFor(zone, year) }));
  const extremes = extremeZones(zoneList, year);
  const wanted = (zone: string, category: Category): boolean => {
    if (chosen) return chosen.includes(category);
    if (preset === 'deep') return true;
    if (DAILY.includes(category)) return true;
    if (preset === 'quick') return false;
    // standard:
    if (category.startsWith('change-')) return zones !== undefined || REPRESENTATIVE_CHANGE_ZONES.includes(zone);
    if (CALENDAR.includes(category)) return extremes.includes(zone);
    return false; // midnight and before-midnight are in deep only
  };

  const scenarios: Scenario[] = [];
  for (const { zone, instants } of perZone) {
    const seen = new Set<string>();
    for (const instant of instants) {
      if (!wanted(zone, instant.category)) continue;
      // The same moment in the same zone is one run, whichever edge case found it first.
      const run = `${instant.instant}|${instant.tick}`;
      if (seen.has(run)) continue;
      seen.add(run);
      scenarios.push({ id: `${zone}@${instant.key}`, zone, ...instant });
    }
  }
  if (scenarios.length === 0) {
    // Only change-* categories can come up empty: every zone has daily and calendar instants.
    throw new RangeError(
      `tzfuzz: no scenarios match: ${(chosen ?? []).join(', ')} gives nothing for ${zoneList.join(', ')} in ${year} ` +
        `(change-* categories need a zone whose offset changes that year)`,
    );
  }
  return scenarios;
}
