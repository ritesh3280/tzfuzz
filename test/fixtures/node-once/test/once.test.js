import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, openSync } from 'node:fs';
import path from 'node:path';

const firstTimeInKolkata = () => {
  if (!['Asia/Calcutta', 'Asia/Kolkata'].includes(new Intl.DateTimeFormat().resolvedOptions().timeZone)) return false;
  try {
    closeSync(openSync(path.join(process.env.ONCE_STATE_DIR, 'kolkata'), 'wx'));
    return true;
  } catch {
    return false;
  }
};

test('fails only the first time it runs in Kolkata', () => {
  assert.ok(!firstTimeInKolkata(), 'failed on its first run in Kolkata');
});
