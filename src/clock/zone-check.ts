/**
 * The canonical name of a zone, so aliases compare equal: Asia/Kolkata and Asia/Calcutta are one
 * zone, Etc/UTC is UTC. undefined if Intl can't name it. Only for names known to be valid, such as
 * the scenario's zone: whether Intl accepts a spelling isn't whether Node runs in that zone.
 */
export function canonicalZone(tz: string | undefined): string | undefined {
  if (!tz) return undefined;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/**
 * The zone this process is really using right now. It follows changes to process.env.TZ, and is
 * undefined when Node couldn't resolve TZ: for example `asia/tokyo`, which runs as UTC on Linux
 * (and on macOS gives Date one zone and Intl none).
 */
export function effectiveZone(): string | undefined {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * A check to run on every use of the clock: calls `report` once, on the first use where the
 * process is no longer in the `expected` zone, and then never again. A plain string compare on
 * most calls. Only when TZ's string differs does it ask which zone is really in effect, so an alias
 * like `:Asia/Tokyo` isn't reported, and an alias seen once is remembered.
 */
export function zoneCheck(
  expected: string,
  report: (actual: string | undefined) => void,
  readTZ: () => string | undefined = () => process.env.TZ,
  readEffective: () => string | undefined = effectiveZone,
): () => void {
  const want = canonicalZone(expected);
  let knownSame: string | undefined = expected;
  let done = false;
  return () => {
    if (done) return;
    const actual = readTZ();
    if (actual === knownSame) return;
    // Trust the zone in effect, not the string: an unset TZ on a machine already in the expected
    // zone changes nothing, while "asia/tokyo" isn't Tokyo at all.
    const effective = readEffective();
    if (effective !== undefined && canonicalZone(effective) === want) {
      knownSame = actual;
      return;
    }
    done = true;
    try {
      report(actual);
    } catch {
      // Reporting must never break the project's tests.
    }
  };
}
