import { describe, expect, it } from 'vitest';
import { dueDay, isLabClosedToday, tomorrow } from '../src/schedule';

const localDate = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

describe('lab schedule', () => {
  it('is closed on a holiday', () => {
    expect(isLabClosedToday([localDate(new Date())])).toBe(true);
  });

  it('tomorrow is the same time tomorrow', () => {
    const now = new Date();
    const next = tomorrow(now);
    expect(localDate(next)).toBe(localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)));
    expect(next.getHours()).toBe(now.getHours());
  });

  it('reads the due day from a date', () => {
    expect(dueDay('2026-03-10')).toBe(10);
  });
});
