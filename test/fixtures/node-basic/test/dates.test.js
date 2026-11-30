// A small project for tzfuzz's own tests: test/runner.test.js runs it under scenarios.
import { describe, it, test, after } from 'node:test';
import assert from 'node:assert/strict';

test('always passes', () => {});

describe('labs', () => {
  describe('holidays', () => {
    // The Dandy bug: "today" taken from the UTC date. Fails wherever the local date isn't the UTC date.
    it('today in UTC is today locally', () => {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const local = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      assert.equal(now.toISOString().slice(0, 10), local);
    });
  });
});

test('skipped one', { skip: true }, () => {});
test('todo one', { todo: true }, () => {});

describe('cleanup', () => {
  // Its test passes; only the hook fails.
  after(() => {
    throw new Error('teardown broke');
  });
  it('tidies up', () => {});
});
