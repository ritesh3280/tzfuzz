import assert from 'node:assert/strict';
import test from 'node:test';
import { OPERATORS, applySite, findSites, maskComments } from './operators.mjs';

const operatorById = (id) => OPERATORS.find((operator) => operator.id === id);

function mutantsOf(id, source) {
  return findSites(source, [operatorById(id)]).map((site) => applySite(source, site));
}

test('getter-local-to-utc swaps each local getter, one per mutant', () => {
  const source = 'const a = d.getMonth(); const b = d.getHours(); d.getUTCDate(); d.getTime();';
  assert.deepEqual(mutantsOf('getter-local-to-utc', source), [
    'const a = d.getUTCMonth(); const b = d.getHours(); d.getUTCDate(); d.getTime();',
    'const a = d.getMonth(); const b = d.getUTCHours(); d.getUTCDate(); d.getTime();',
  ]);
});

test('getFullYear belongs only to year-getter-local-to-utc', () => {
  assert.deepEqual(mutantsOf('year-getter-local-to-utc', 'd.getFullYear(); d.getMonth();'), ['d.getUTCFullYear(); d.getMonth();']);
  assert.deepEqual(mutantsOf('getter-local-to-utc', 'd.getFullYear();'), []);
});

test('day-arithmetic-as-24h covers constructor, date-fns, dayjs and luxon day arithmetic', () => {
  assert.deepEqual(mutantsOf('day-arithmetic-as-24h', 'new Date(y, m, d.getDate() + 1, 9);'), [
    'new Date(new Date(y, m, d.getDate(), 9).getTime() + (1) * 86400000);',
  ]);
  assert.deepEqual(mutantsOf('day-arithmetic-as-24h', "import { addDays, subDays } from 'date-fns';\naddDays(start, n); subDays(f(a, b), 2);"), [
    "import { addDays, subDays } from 'date-fns';\nnew Date(new Date(start).getTime() + (n) * 86400000); subDays(f(a, b), 2);",
    "import { addDays, subDays } from 'date-fns';\naddDays(start, n); new Date(new Date(f(a, b)).getTime() - (2) * 86400000);",
  ]);
  assert.deepEqual(mutantsOf('day-arithmetic-as-24h', "import dayjs from 'dayjs';\nx.add(n, 'day'); x.add(1, 'month');"), [
    "import dayjs from 'dayjs';\nx.add((n) * 24, 'hour'); x.add(1, 'month');",
  ]);
  assert.deepEqual(mutantsOf('day-arithmetic-as-24h', "import { DateTime } from 'luxon';\nx.plus({ days: 7 }); x.minus({ days });"), [
    "import { DateTime } from 'luxon';\nx.plus({ hours: (7) * 24 }); x.minus({ days });",
    "import { DateTime } from 'luxon';\nx.plus({ days: 7 }); x.minus({ hours: (days) * 24 });",
  ]);
});

test('library day arithmetic needs the library import and ignores local declarations', () => {
  assert.deepEqual(mutantsOf('day-arithmetic-as-24h', 'addDays(a, 1); x.add(1, "day"); x.plus({ days: 1 });'), []);
  assert.deepEqual(mutantsOf('day-arithmetic-as-24h', "import 'date-fns';\nfunction addDays(a, b) {} obj.addDays(a, 1);"), []);
});

test('month-add-without-clamp replaces date-fns month arithmetic with overflowing setMonth', () => {
  assert.deepEqual(mutantsOf('month-add-without-clamp', "import { addMonths } from 'date-fns';\naddMonths(start, 1);"), [
    "import { addMonths } from 'date-fns';\nnew Date(new Date(start).setMonth(new Date(start).getMonth() + (1)));",
  ]);
});

test('month-add-without-clamp removes a hand-written overflow clamp', () => {
  assert.deepEqual(mutantsOf('month-add-without-clamp', 'if (d.getDate() < day) {\n  d.setDate(0);\n}'), [
    'if (d.getDate() < day) {\n  d.getTime();\n}',
  ]);
  assert.deepEqual(mutantsOf('month-add-without-clamp', 'if (x.getUTCDate() !== day) x.setUTCDate(0);'), ['if (x.getUTCDate() !== day) x.getTime();']);
  assert.deepEqual(mutantsOf('month-add-without-clamp', 'if (monthEnd) d.setDate(0);'), []);
});

test('month-add-without-clamp also removes a clamp guarded by a month check', () => {
  assert.deepEqual(mutantsOf('month-add-without-clamp', 'if (r.getMonth() !== ((t % 12) + 12) % 12) {\n  r.setDate(0);\n}'), [
    'if (r.getMonth() !== ((t % 12) + 12) % 12) {\n  r.getTime();\n}',
  ]);
});

test('luxon local dates and day boundaries move to UTC', () => {
  const header = "import { DateTime } from 'luxon';\n";
  assert.deepEqual(mutantsOf('iso-slice-for-local-date', `${header}now.setZone(z).toISODate(); now.toFormat('yyyy-MM-dd'); now.toFormat('HH');`), [
    `${header}now.setZone(z).toUTC().toISODate(); now.toFormat('yyyy-MM-dd'); now.toFormat('HH');`,
    `${header}now.setZone(z).toISODate(); now.toUTC().toFormat('yyyy-MM-dd'); now.toFormat('HH');`,
  ]);
  assert.deepEqual(mutantsOf('day-boundary-in-utc', `${header}now.startOf('day'); now.startOf('month');`), [
    `${header}now.toUTC().startOf('day'); now.startOf('month');`,
  ]);
  assert.deepEqual(mutantsOf('iso-slice-for-local-date', 'now.toISODate();'), []);
});

test('day-boundary-in-utc and iso-slice cover date-fns and dayjs helpers', () => {
  assert.deepEqual(mutantsOf('day-boundary-in-utc', "import { startOfDay } from 'date-fns';\nstartOfDay(now);"), [
    "import { startOfDay } from 'date-fns';\nnew Date(new Date(now).setUTCHours(0, 0, 0, 0));",
  ]);
  assert.deepEqual(mutantsOf('iso-slice-for-local-date', "import { format } from 'date-fns';\nformat(now, 'yyyy-MM-dd'); format(now, 'HH:mm');"), [
    "import { format } from 'date-fns';\nnew Date(now).toISOString().slice(0, 10); format(now, 'HH:mm');",
  ]);
  assert.deepEqual(mutantsOf('iso-slice-for-local-date', "import dayjs from 'dayjs';\nconst today = dayjs().format('YYYY-MM-DD');"), [
    "import dayjs from 'dayjs';\nconst today = new Date().toISOString().slice(0, 10);",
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
    'if (a.getDate() < day) a.setDate(0);',
  ].join('\n');
  const sites = findSites(samples);
  assert.deepEqual(new Set(sites.map((site) => site.operator)), new Set(OPERATORS.map((operator) => operator.id)));
  for (const site of sites) assert.notEqual(applySite(samples, site), samples);
});
