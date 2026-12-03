import assert from 'node:assert/strict';
import test from 'node:test';
import { OPERATORS, applySite, findSites, maskComments } from './operators.mjs';

const operatorById = (id) => OPERATORS.find((operator) => operator.id === id);

function mutantsOf(id, source) {
  return findSites(source, [operatorById(id)]).map((site) => applySite(source, site));
}

test('getter-local-to-utc swaps each local getter, one per mutant', () => {
  const source = 'const a = d.getFullYear(); const b = d.getHours(); d.getUTCDate(); d.getTime();';
  assert.deepEqual(mutantsOf('getter-local-to-utc', source), [
    'const a = d.getUTCFullYear(); const b = d.getHours(); d.getUTCDate(); d.getTime();',
    'const a = d.getFullYear(); const b = d.getUTCHours(); d.getUTCDate(); d.getTime();',
  ]);
});

test('getter-local-to-utc covers month, date, day and minutes', () => {
  const source = 'x.getMonth(); x.getDate(); x.getDay(); x.getMinutes();';
  assert.deepEqual(
    mutantsOf('getter-local-to-utc', source).map((mutant) => mutant.match(/getUTC\w+/)[0]),
    ['getUTCMonth', 'getUTCDate', 'getUTCDay', 'getUTCMinutes'],
  );
});

test('getter-utc-to-local swaps UTC getters back', () => {
  assert.deepEqual(mutantsOf('getter-utc-to-local', 'a.getUTCDate(); a.getDate();'), ['a.getDate(); a.getDate();']);
});

test('operators ignore text inside comments', () => {
  const source = '// d.getDate()\n/* d.getHours() */\nd.getDay();';
  assert.deepEqual(mutantsOf('getter-local-to-utc', source), ['// d.getDate()\n/* d.getHours() */\nd.getUTCDay();']);
});

test('maskComments keeps length and leaves comment markers inside strings alone', () => {
  const source = "const url = 'http://x'; // note";
  const masked = maskComments(source);
  assert.equal(masked.length, source.length);
  assert.equal(masked.trimEnd(), "const url = 'http://x';");
});

test('day-arithmetic-as-24h turns setDate arithmetic into milliseconds', () => {
  assert.deepEqual(mutantsOf('day-arithmetic-as-24h', 'next.setDate(next.getDate() + days);'), [
    'next.setTime(next.getTime() + (days) * 86400000);',
  ]);
  assert.deepEqual(mutantsOf('day-arithmetic-as-24h', 'this.date.setDate(this.date.getDate() - (n + 1));'), [
    'this.date.setTime(this.date.getTime() - ((n + 1)) * 86400000);',
  ]);
});

test('day-arithmetic-as-24h skips setDate on a different date', () => {
  assert.deepEqual(mutantsOf('day-arithmetic-as-24h', 'a.setDate(b.getDate() + 1); a.setDate(5);'), []);
});

test('constructor-local-to-utc wraps multi-argument constructors only', () => {
  const source = 'new Date(y, m, d, 5); new Date(ms); new Date(Date.UTC(y, m)); new Date(a(1, 2), 3);';
  assert.deepEqual(mutantsOf('constructor-local-to-utc', source), [
    'new Date(Date.UTC(y, m, d, 5)); new Date(ms); new Date(Date.UTC(y, m)); new Date(a(1, 2), 3);',
    'new Date(y, m, d, 5); new Date(ms); new Date(Date.UTC(y, m)); new Date(Date.UTC(a(1, 2), 3));',
  ]);
});

test('constructor-utc-to-local unwraps Date.UTC', () => {
  assert.deepEqual(mutantsOf('constructor-utc-to-local', 'new Date(Date.UTC(y, m, f(1, 2)));'), ['new Date(y, m, f(1, 2));']);
  assert.deepEqual(mutantsOf('constructor-utc-to-local', 'new Date(Date.UTC(y) + 5);'), []);
});

test('date-only-string-to-local makes a date-only literal local', () => {
  assert.deepEqual(mutantsOf('date-only-string-to-local', "new Date('2026-03-08'); new Date('2026-03-08T10:00:00Z');"), [
    "new Date('2026-03-08T00:00:00'); new Date('2026-03-08T10:00:00Z');",
  ]);
  assert.deepEqual(mutantsOf('date-only-string-to-local', 'new Date(`${y}-${m}-${d}`);'), ['new Date(`${y}-${m}-${d}T00:00:00`);']);
});

test('local-string-to-utc adds Z to a zone-less date-time literal', () => {
  assert.deepEqual(mutantsOf('local-string-to-utc', 'new Date("2026-03-08T10:30:00"); new Date("2026-03-08T10:30:00Z"); new Date("2026-03-08");'), [
    'new Date("2026-03-08T10:30:00Z"); new Date("2026-03-08T10:30:00Z"); new Date("2026-03-08");',
  ]);
});

test('timezone-offset operators negate and zero the offset', () => {
  const source = 'const ms = d.getTimezoneOffset() * 60000;';
  assert.deepEqual(mutantsOf('timezone-offset-negated', source), ['const ms = d.getTimezoneOffset() * -1 * 60000;']);
  assert.deepEqual(mutantsOf('timezone-offset-zero', source), ['const ms = d.getTimezoneOffset() * 0 * 60000;']);
});

test('time-zone-option-dropped removes the property and keeps valid object syntax', () => {
  const guard = 'Intl.DateTimeFormat;';
  assert.deepEqual(mutantsOf('time-zone-option-dropped', `${guard} f('en', { timeZone: tz, hour: 'numeric' });`), [
    `${guard} f('en', {  hour: 'numeric' });`,
  ]);
  assert.deepEqual(mutantsOf('time-zone-option-dropped', `${guard} f('en', { hour: 'numeric', timeZone: zoneOf(a, b) });`), [
    `${guard} f('en', { hour: 'numeric'});`,
  ]);
  assert.deepEqual(mutantsOf('time-zone-option-dropped', `${guard} f('en', { hour: 'numeric', timeZone });`), [
    `${guard} f('en', { hour: 'numeric'});`,
  ]);
});

test('time-zone-option-dropped ignores type annotations and files without Intl formatting', () => {
  assert.deepEqual(mutantsOf('time-zone-option-dropped', 'toLocaleString(); type O = { timeZone: string };'), []);
  assert.deepEqual(mutantsOf('time-zone-option-dropped', 'f({ timeZone: tz });'), []);
});

test('day-boundary-in-utc switches start and end of day to UTC', () => {
  assert.deepEqual(mutantsOf('day-boundary-in-utc', 'd.setHours(0, 0, 0, 0); e.setHours(23,59,59,999); f.setHours(12, 0, 0, 0);'), [
    'd.setUTCHours(0, 0, 0, 0); e.setHours(23,59,59,999); f.setHours(12, 0, 0, 0);',
    'd.setHours(0, 0, 0, 0); e.setUTCHours(23,59,59,999); f.setHours(12, 0, 0, 0);',
  ]);
});

test('iso-slice-for-local-date replaces local date formatters with the UTC date', () => {
  assert.deepEqual(mutantsOf('iso-slice-for-local-date', 'const s = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;'), [
    'const s = `${d.toISOString().slice(0, 10)}`;',
  ]);
  assert.deepEqual(mutantsOf('iso-slice-for-local-date', "const s = day.toLocaleDateString('en-CA', opts);"), [
    'const s = day.toISOString().slice(0, 10);',
  ]);
  assert.deepEqual(mutantsOf('iso-slice-for-local-date', "const s = day.toLocaleDateString('en-US');"), []);
});

test('every operator produces a mutant that differs from the source', () => {
  const samples = [
    'a.getDate(); a.getUTCDate(); a.setDate(a.getDate() + 1); new Date(1, 2); new Date(Date.UTC(1, 2));',
    "new Date('2026-01-01'); new Date('2026-01-01T00:00:00'); a.getTimezoneOffset(); DateTimeFormat; f({ timeZone: z });",
    'a.setHours(0, 0, 0, 0); `${a.getFullYear()}-${a.getMonth()}-${a.getDate()}`;',
  ].join('\n');
  const sites = findSites(samples);
  assert.deepEqual(new Set(sites.map((site) => site.operator)), new Set(OPERATORS.map((operator) => operator.id)));
  for (const site of sites) assert.notEqual(applySite(samples, site), samples);
});
