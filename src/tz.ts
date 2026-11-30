/** A local wall-clock time in some zone. `month` is 1-12, unlike Date's 0-11. */
export interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  ms: number;
}

/** A wall time to look up. `hour`, `minute`, `second` and `ms` default to 0. */
export type WallInput = Pick<Wall, 'year' | 'month' | 'day'> &
  Partial<Pick<Wall, 'hour' | 'minute' | 'second' | 'ms'>>;

/** How toInstant picks an instant; the same names and meanings as Temporal's `disambiguation`. */
export type Prefer = 'compatible' | 'earlier' | 'later';

const DAY = 86_400_000;

// Creating a formatter costs about 10x more than using one, so keep one per zone.
// Keyed by the caller's string: resolvedOptions().timeZone renames zones
// (Asia/Kolkata becomes Asia/Calcutta), and tzfuzz shows users the name they gave.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  // A missing timeZone option would silently mean "this process's zone".
  if (typeof zone !== 'string') {
    throw new TypeError(`tzfuzz: time zone must be a string, got ${typeof zone}`);
  }
  let f = formatters.get(zone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hourCycle: 'h23', // midnight is hour 0, never 24
        era: 'short', // en-US shows years before 1 AD as BC; without the era they'd look positive
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      });
    } catch {
      throw new RangeError(`tzfuzz: unknown time zone "${zone}"`);
    }
    formatters.set(zone, f);
  }
  return f;
}

// Date's range is ±8.64e15 ms. Keep 2 days of margin: near the edges a wall time can fall
// outside that range (zones are up to 14 h from UTC), and toInstant looks a day either side.
const LIMIT = 8.64e15 - 2 * DAY;

function checkInstant(instantMs: number): void {
  // A missing instant would make formatToParts use "now" (fake now under the clock).
  if (typeof instantMs !== 'number') {
    throw new TypeError(`tzfuzz: instant must be a number of epoch milliseconds, got ${typeof instantMs}`);
  }
  // Fractions give fake offsets: formatToParts truncates them, but the ms arithmetic doesn't.
  if (!Number.isInteger(instantMs) || Math.abs(instantMs) > LIMIT) {
    throw new RangeError(
      `tzfuzz: instant must be whole epoch milliseconds at least 2 days inside Date's range, got ${instantMs}`,
    );
  }
}

/** What a clock in `zone` shows at `instantMs`. There is always exactly one answer. */
export function wallTime(instantMs: number, zone: string): Wall {
  checkInstant(instantMs);
  const wall: Wall = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0, ms: 0 };
  let bc = false;
  for (const part of formatter(zone).formatToParts(instantMs)) {
    // Read parts by type, never by position: the order depends on the locale.
    if (part.type === 'era') bc = part.value === 'BC';
    else if (part.type in wall) wall[part.type as keyof Wall] = Number(part.value);
  }
  // en-US has no year 0: 1 BC comes right before 1 AD. Date calls 1 BC year 0.
  if (bc) wall.year = 1 - wall.year;
  // formatToParts has no milliseconds, but offsets are always whole seconds, so the
  // wall time's ms are the instant's ms. `%` keeps the sign, hence the + 1000.
  wall.ms = ((instantMs % 1000) + 1000) % 1000;
  return wall;
}

/** Reads a wall time as if it were UTC. Not Date.UTC: that maps years 0-99 to 1900-1999. */
function wallAsUtc(wall: Wall): number {
  const d = new Date(0);
  d.setUTCFullYear(wall.year, wall.month - 1, wall.day);
  d.setUTCHours(wall.hour, wall.minute, wall.second, wall.ms);
  return d.getTime();
}

/**
 * The zone's offset in whole milliseconds. Use this inside tz.ts instead of offsetMinutes * 60000,
 * which doesn't always convert back exactly (Blantyre's 1900 offset comes back as 7818000.000000001).
 * That error is far below float resolution for any real instant, so it changes no result today,
 * but whole milliseconds are exact by construction instead of by luck.
 */
function offsetMs(instantMs: number, zone: string): number {
  return wallAsUtc(wallTime(instantMs, zone)) - instantMs;
}

/**
 * How many minutes `zone` is ahead of UTC at `instantMs`: India is +330, Newfoundland -210.
 * That's the opposite sign from Date.prototype.getTimezoneOffset(), which gives -330 for India.
 * Can be fractional where zones used local mean time (Kolkata in 1850: 353.47, Monrovia until
 * 1972: -44.5). getTimezoneOffset() truncates those to whole minutes; this doesn't.
 */
export function offsetMinutes(instantMs: number, zone: string): number {
  return offsetMs(instantMs, zone) / 60000;
}

const WALL_FIELDS = ['year', 'month', 'day', 'hour', 'minute', 'second', 'ms'] as const;

function describe(wall: Wall): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)} ${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}.${pad(wall.ms, 3)}`;
}

/**
 * Checks a wall time and reads it as if it were UTC. Date silently rolls impossible values
 * over (Feb 30 becomes Mar 2, hour 24 the next day), so every field is read back afterwards.
 */
function checkedWallAsUtc(input: WallInput): number {
  if (typeof input !== 'object' || input === null) {
    throw new TypeError(`tzfuzz: wall time must be an object, got ${input === null ? 'null' : typeof input}`);
  }
  const wall = {} as Wall;
  for (const field of WALL_FIELDS) {
    const value: unknown = input[field as keyof WallInput];
    const optional = field !== 'year' && field !== 'month' && field !== 'day';
    if (value === undefined && optional) {
      wall[field] = 0;
    } else if (typeof value !== 'number') {
      throw new TypeError(`tzfuzz: wall.${field} must be a number, got ${value === null ? 'null' : typeof value}`);
    } else if (!Number.isInteger(value)) {
      throw new RangeError(`tzfuzz: wall.${field} must be a whole number, got ${value}`);
    } else {
      wall[field] = value;
    }
  }
  const utc = wallAsUtc(wall);
  // toInstant looks a day either side, and those instants must pass checkInstant.
  if (Number.isNaN(utc) || Math.abs(utc) > LIMIT - DAY) {
    throw new RangeError(`tzfuzz: wall time ${describe(wall)} is outside the supported range`);
  }
  const back = new Date(utc);
  const readBack = [
    back.getUTCFullYear(), back.getUTCMonth() + 1, back.getUTCDate(),
    back.getUTCHours(), back.getUTCMinutes(), back.getUTCSeconds(), back.getUTCMilliseconds(),
  ];
  if (WALL_FIELDS.some((field, i) => readBack[i] !== wall[field])) {
    throw new RangeError(`tzfuzz: ${describe(wall)} is not a real date and time`);
  }
  return utc;
}

/**
 * The instant at which a clock in `zone` shows `wall`. Usually there is one (`exact`). Where the
 * offset changes there can be two (`overlap`: the clocks went back and repeat this time) or none
 * (`gap`: the clocks jumped over it). `prefer` chooses, like Temporal's `disambiguation`:
 * - `compatible` (default): the earlier one in an overlap; in a gap, shift forward by the gap.
 * - `earlier`: the earlier one in an overlap; in a gap, shift back by the gap.
 * - `later`: the later one in an overlap; in a gap, shift forward by the gap.
 */
export function toInstant(
  wall: WallInput,
  zone: string,
  prefer: Prefer = 'compatible',
): { instant: number; kind: 'exact' | 'gap' | 'overlap' } {
  if (prefer !== 'compatible' && prefer !== 'earlier' && prefer !== 'later') {
    throw new RangeError(`tzfuzz: prefer must be "compatible", "earlier" or "later", got ${String(prefer)}`);
  }
  const utc = checkedWallAsUtc(wall);
  // Near an offset change, the only possible offsets are the ones on either side of it.
  // A day is wider than any change (Samoa's was 24 h) and much narrower than the time between
  // two changes (at least 7 days in every zone from 1900 to 2037).
  const withOffsetBefore = utc - offsetMs(utc - DAY, zone);
  const withOffsetAfter = utc - offsetMs(utc + DAY, zone);
  // Away from a change the two candidates are the same instant, so count it once.
  const matches = [...new Set([withOffsetBefore, withOffsetAfter])].filter(
    (instant) => instant + offsetMs(instant, zone) === utc,
  );
  if (matches.length === 1) return { instant: matches[0], kind: 'exact' };
  // Choose by value, not by position: `earlier` is the smaller instant, `later` the larger.
  if (matches.length === 2) {
    return { instant: prefer === 'later' ? Math.max(...matches) : Math.min(...matches), kind: 'overlap' };
  }
  const shiftedBack = Math.min(withOffsetBefore, withOffsetAfter);
  const shiftedForward = Math.max(withOffsetBefore, withOffsetAfter);
  return { instant: prefer === 'earlier' ? shiftedBack : shiftedForward, kind: 'gap' };
}

/** One change of a zone's UTC offset. Offsets are in minutes, like offsetMinutes. */
export interface Transition {
  /** The first millisecond with the new offset. */
  at: number;
  offsetBefore: number;
  offsetAfter: number;
  /** `gap`: the offset went up and clocks jumped forward. `overlap`: it went down and clocks repeat. */
  kind: 'gap' | 'overlap';
}

const STEP = 6 * 3_600_000;

function utcYearStart(year: number): number {
  const d = new Date(0);
  d.setUTCFullYear(year, 0, 1); // not Date.UTC, which turns years 0-99 into 1900-1999
  return d.getTime();
}

/**
 * Every change of `zone`'s UTC offset in the UTC year `year` (from Jan 1 00:00Z up to, not
 * including, the next Jan 1), in order. UTC years, because a local year is ambiguous when a
 * change crosses local midnight (Khandyga, 2003: Dec 31 23:59 became Jan 1 01:00).
 * Steps every 6 hours and binary-searches each change to the exact millisecond. That assumes
 * no two changes within 6 hours of each other; the closest pair in any zone from 1900 to 2037
 * is 7 days apart.
 */
export function transitions(zone: string, year: number): Transition[] {
  if (typeof year !== 'number') {
    throw new TypeError(`tzfuzz: year must be a number, got ${typeof year}`);
  }
  if (!Number.isInteger(year)) {
    throw new RangeError(`tzfuzz: year must be a whole number, got ${year}`);
  }
  const start = utcYearStart(year);
  const end = utcYearStart(year + 1);
  // The scan reads from 1 ms before the year to 1 ms before the next, and all of it must pass
  // checkInstant. Without this, a year past the range quietly returned [].
  if (!(start - 1 >= -LIMIT && end - 1 <= LIMIT)) {
    throw new RangeError(`tzfuzz: year ${year} is outside the supported range`);
  }

  const found: Transition[] = [];
  // Start 1 ms early: a change at exactly Jan 1 00:00Z (Ceuta in 1901) only shows up when
  // compared with the moment before it.
  let t = start - 1;
  let offset = offsetMs(t, zone);
  while (t < end - 1) {
    // Clamp the last step so the scan ends exactly at the year's last millisecond.
    const next = Math.min(t + STEP, end - 1);
    const nextOffset = offsetMs(next, zone);
    if (nextOffset !== offset) {
      // Binary search: lo always has the old offset, hi never does.
      let lo = t;
      let hi = next;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2); // instants must be whole milliseconds
        if (offsetMs(mid, zone) === offset) lo = mid;
        else hi = mid;
      }
      const after = offsetMs(hi, zone);
      found.push({
        at: hi,
        offsetBefore: offset / 60000,
        offsetAfter: after / 60000,
        kind: after > offset ? 'gap' : 'overlap',
      });
    }
    t = next;
    offset = nextOffset;
  }
  return found;
}
