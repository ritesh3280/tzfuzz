import { test } from 'node:test';
import assert from 'node:assert/strict';

const localDate = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

test('today in UTC is today locally', () => {
  const now = new Date();
  assert.equal(now.toISOString().slice(0, 10), localDate(now));
});

test('today is 24 hours long', () => {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfTomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  assert.equal(startOfTomorrow - startOfToday, 24 * 60 * 60 * 1000);
});

test('the offset from UTC is a whole number of hours', () => {
  assert.equal(new Date().getTimezoneOffset() % 60, 0);
});

test('it is not November', () => {
  assert.notEqual(new Date().getMonth(), 10);
});
