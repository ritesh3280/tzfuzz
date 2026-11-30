import { test } from 'node:test';

// Looks like the scenario's zone, but Node doesn't resolve lowercase names: Linux runs it as UTC,
// and on macOS Date and Intl disagree about it. A real pin.
process.env.TZ = 'asia/tokyo';

// Only a fixed date, never "now": the zone still changes what getHours() returns.
test('reads the hour of a fixed instant', () => {
  new Date('2026-03-10T00:00:00Z').getHours();
});
