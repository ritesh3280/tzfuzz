import { test } from 'node:test';

// Pins the zone, the way many projects make their tests deterministic.
process.env.TZ = 'UTC';

// Only a fixed date, never "now": the zone still changes what getHours() returns.
test('reads the hour of a fixed instant', () => {
  new Date('2026-03-10T00:00:00Z').getHours();
});
