import { openSync, closeSync } from 'node:fs';
import path from 'node:path';

// True only the first time `name` is claimed across all runs of one sweep. The state folder comes
// from the test that starts the sweep. Creating with "wx" is atomic, so parallel runs can't both win.
export function firstTime(name) {
  try {
    closeSync(openSync(path.join(process.env.SWEEP_STATE_DIR, name), 'wx'));
    return true;
  } catch {
    return false;
  }
}

export const zone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;
