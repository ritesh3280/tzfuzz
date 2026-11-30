import { toInstant, transitions, wallTime, type Transition, type Wall } from './tz.js';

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
