import assert from 'node:assert/strict';
import test from 'node:test';
import { killOfRow, mcnemarExactP, wilson } from './shared.mjs';

test('wilson matches published values for 8 of 10', () => {
  const { low, high } = wilson(8, 10);
  assert.ok(Math.abs(low - 0.4902) < 0.001);
  assert.ok(Math.abs(high - 0.9433) < 0.001);
});

test('wilson of nothing is empty and of everything stays below 1', () => {
  assert.deepEqual(wilson(0, 0), { low: 0, high: 0 });
  assert.ok(Math.abs(wilson(10, 10).low - 10 / (10 + 1.96 ** 2)) < 1e-9);
});

test('mcnemar exact p-value', () => {
  assert.equal(mcnemarExactP(0, 5), 0.0625);
  assert.equal(mcnemarExactP(3, 3), 1);
  assert.equal(mcnemarExactP(0, 0), 1);
});

test('a kill needs a failure the control run did not already have', () => {
  const control = { method: 'plain', status: 'ok', failed: ['a'] };
  assert.equal(killOfRow({ method: 'plain', status: 'ok', failed: ['a'] }, control).killed, false);
  assert.deepEqual(killOfRow({ method: 'plain', status: 'ok', failed: ['a', 'b'] }, control).newFailures, ['b']);
});

test('a crashed plain run counts as detected but a refused tzfuzz run does not', () => {
  const control = { status: 'ok', failed: [] };
  assert.equal(killOfRow({ method: 'plain', status: 'error', failed: [] }, control).killed, true);
  assert.equal(killOfRow({ method: 'tzfuzz-quick', status: 'error', failed: [] }, control).killed, false);
});
