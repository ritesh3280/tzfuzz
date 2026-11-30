import { test } from 'node:test';

// Leaves TZ alone.

// Only a fixed date, never "now": the zone still changes what getHours() returns.
test('reads the hour of a fixed instant', () => {
  new Date('2026-03-10T00:00:00Z').getHours();
});
