import { test } from 'node:test';
import { writeFileSync } from 'node:fs';

// Hangs forever. Its process id goes to a file, so the test can check it was killed on timeout.
test('hangs forever', { timeout: 3_600_000 }, () => {
  if (process.env.HANG_PID_FILE) writeFileSync(process.env.HANG_PID_FILE, String(process.pid));
  return new Promise(() => setInterval(() => {}, 1000));
});
