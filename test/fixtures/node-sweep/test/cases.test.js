// Every way a test can be classified by the sweep. test/sweep.test.js runs it with a short
// scenario list: UTC, Asia/Tokyo and Asia/Kolkata, each at local 00:30 ("early").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstTime, zone } from './state.js';

// A real zone bug: "today" from the UTC date. Local 00:30 in Tokyo and Kolkata is still the
// previous day in UTC, so it fails there and nowhere else.
test('today in UTC is today locally', () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  assert.equal(now.toISOString().slice(0, 10), `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
});

// Already broken: excluded as "failed".
test('always fails', () => {
  assert.fail('broken everywhere');
});

// Fails exactly once, in whichever baseline run gets there first: excluded as "flaky". Runs with
// tzfuzz's clock (TZFUZZ_NOW set) don't take part, so the control can't get there first.
test('flaky in the baseline', () => {
  if (process.env.TZFUZZ_NOW === undefined) assert.ok(!firstTime('baseline-flaky'), 'failed on its first run');
});

// Passes normally but fails with tzfuzz present: the Date proxy's source text isn't
// "function Date()". Excluded as "fails under tzfuzz's clock", not reported in every zone.
test('checks the source text of Date', () => {
  assert.match(Function.prototype.toString.call(Date), /function Date\(\)/);
});

// Fails the first time it runs in Kolkata, then passes, whatever order the runs happen in.
test('fails once in Kolkata', () => {
  if (zone() === 'Asia/Calcutta' || zone() === 'Asia/Kolkata') {
    assert.ok(!firstTime('kolkata-once'), 'failed on its first run in Kolkata');
  }
});

// Its name contains the date, so under each scenario's fake clock (June 15, 2026) it has a
// different id than in the baseline. It fails in every scenario, which can't be compared:
// "unmatched". It passes at any real time from now on, so the baseline never excludes it.
test(`works on ${new Date().toDateString()}`, () => {
  assert.ok(Date.now() >= Date.UTC(2026, 6, 1), 'fails before July 2026, where the scenarios are');
});
