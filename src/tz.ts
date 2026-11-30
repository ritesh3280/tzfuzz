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
const LIMIT = 8.64e15 - 2 * 86_400_000;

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
 * How many minutes `zone` is ahead of UTC at `instantMs`: India is +330, Newfoundland -210.
 * That's the opposite sign from Date.prototype.getTimezoneOffset(), which gives -330 for India.
 * Can be fractional where zones used local mean time (Kolkata in 1850: 353.47, Monrovia until
 * 1972: -44.5). getTimezoneOffset() truncates those to whole minutes; this doesn't.
 */
export function offsetMinutes(instantMs: number, zone: string): number {
  return (wallAsUtc(wallTime(instantMs, zone)) - instantMs) / 60000;
}
