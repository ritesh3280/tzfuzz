import { test, expect } from 'vitest';

process.env.TZ = 'UTC';

test('reads a fixed date', () => {
  expect(new Date(Date.UTC(2026, 0, 1)).getFullYear()).toBe(2026);
});
