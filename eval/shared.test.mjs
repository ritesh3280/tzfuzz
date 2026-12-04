import assert from 'node:assert/strict';
import test from 'node:test';
import { FAKE_MOMENTS, MATRIX_METHODS, mcnemarExactP, newFailures, wilson } from './shared.mjs';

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

test('only failures the control run did not already have are new', () => {
  assert.deepEqual(newFailures(['UTC|a'], ['UTC|a']), []);
  assert.deepEqual(newFailures(['UTC|a', 'Asia/Tokyo|a'], ['UTC|a']), ['Asia/Tokyo|a']);
});

test('the two 24-run baselines use as many runs as tzfuzz quick has scenarios, with no repeats', () => {
  for (const name of ['matrix24', 'faketime24']) {
    const keys = MATRIX_METHODS[name]('library').map((config) => config.key);
    assert.equal(keys.length, 24);
    assert.equal(new Set(keys).size, 24);
  }
});

test('every chosen moment is a zone and a local time Intl accepts', () => {
  for (const [zone, moment] of FAKE_MOMENTS) {
    assert.doesNotThrow(() => new Intl.DateTimeFormat('en-US', { timeZone: zone }));
    assert.match(moment, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  }
});
