import { test, expect } from 'vitest';

const pad = (n) => String(n).padStart(2, '0');

test('utc date is the local date', () => {
  const now = new Date();
  expect(now.toISOString().slice(0, 10)).toBe(`${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
});
