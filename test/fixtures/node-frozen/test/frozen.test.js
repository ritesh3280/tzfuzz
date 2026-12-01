import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

test('the clock moves while waiting', async () => {
  const before = Date.now();
  await sleep(20);
  assert.ok(Date.now() > before);
});

test('the local date is the UTC date', () => {
  const now = new Date();
  assert.equal(now.getDate(), now.getUTCDate());
});
