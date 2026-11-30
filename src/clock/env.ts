import type { ClockOptions } from './index.js';

const EPOCH_MS = /^-?\d+$/;
// Needs Z or a ±HH:MM offset: without one, Date.parse reads local time, which depends on TZ.
const ISO_WITH_OFFSET = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Reads the fake clock settings from environment variables:
 * - `TZFUZZ_NOW`: epoch milliseconds, or an ISO date-time with `Z` or an offset.
 *   Unset or empty means no fake clock, and this returns undefined.
 * - `TZFUZZ_TICK`: `0` freezes the clock at `TZFUZZ_NOW`, `1` or unset keeps it ticking.
 * When `TZFUZZ_NOW` is set, an IANA-style `TZ` must be a zone Intl knows, because Node
 * silently runs a misspelled zone as UTC. Bad values throw, so tests never run at the wrong time.
 */
export function clockFromEnv(env: Record<string, string | undefined>): ClockOptions | undefined {
  const raw = env.TZFUZZ_NOW?.trim();
  if (!raw) return undefined;

  let now: number;
  const iso = ISO_WITH_OFFSET.exec(raw);
  if (EPOCH_MS.test(raw)) {
    now = Number(raw);
  } else if (iso) {
    // Date.parse rolls impossible days forward (Feb 30 becomes Mar 2), so check the day first.
    const [year, month, day] = [iso[1], iso[2], iso[3]].map(Number);
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    now = day >= 1 && day <= daysInMonth ? Date.parse(raw) : NaN;
  } else {
    throw new Error(
      `tzfuzz: TZFUZZ_NOW must be epoch ms or an ISO date-time with Z or an offset ` +
        `(like 2026-03-08T07:00:00Z), got "${raw}"`,
    );
  }
  if (Number.isNaN(new Date(now).getTime())) {
    throw new Error(`tzfuzz: TZFUZZ_NOW is not a real date and time: "${raw}"`);
  }

  const tick = env.TZFUZZ_TICK?.trim();
  if (tick && tick !== '0' && tick !== '1') {
    throw new Error(`tzfuzz: TZFUZZ_TICK must be 0 (frozen) or 1 (ticking), got "${tick}"`);
  }

  // Node accepts one leading colon (POSIX style), so strip it. File paths (:/etc/localtime)
  // and POSIX rules (JST-9, which always contain a digit) are valid TZ values that Intl
  // can't name, so only IANA-style names are checked; the rest are left to Node.
  const zone = env.TZ?.replace(/^:/, '');
  if (zone && !zone.startsWith('/') && !/\d/.test(zone)) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone });
    } catch {
      throw new Error(
        `tzfuzz: TZ="${env.TZ}" is not a time zone Node knows, so it would silently run as UTC. ` +
          `Use an IANA name like Asia/Tokyo.`,
      );
    }
  }

  return { now, tick: tick !== '0' };
}
