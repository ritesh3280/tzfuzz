// A small project for tzfuzz's own tests: test/vitest.test.js runs it under scenarios.
import { describe, it, test, expect } from 'vitest';

test('always passes', () => {});

describe('labs', () => {
  describe('holidays', () => {
    // The Dandy bug: "today" taken from the UTC date. Fails wherever the local date isn't the UTC date.
    it('today in UTC is today locally', () => {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      expect(now.toISOString().slice(0, 10)).toBe(`${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
    });
  });
});

test.skip('skipped one', () => {});
test.todo('todo one');

// Two tests with the same name: ids tell them apart as #2.
test('same name', () => {});
test('same name', () => {});

// Fails only on its first attempt. With the config's retry it would pass, hiding the failure.
let attempts = 0;
test('fails once, so a retry would hide it', () => {
  attempts++;
  expect(attempts).toBeGreaterThan(1);
});

// No stored snapshot: in CI mode Vitest must fail this instead of writing a snapshot file.
test('has no stored snapshot', () => {
  expect({ when: 'never stored' }).toMatchSnapshot();
});
