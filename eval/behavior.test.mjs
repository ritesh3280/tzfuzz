import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { OPERATORS, applySite, findSites } from './operators.mjs';

function evaluate(zone, program) {
  const outcome = spawnSync(process.execPath, ['--input-type=module', '-e', program], { env: { TZ: zone }, encoding: 'utf8' });
  assert.equal(outcome.status, 0, outcome.stderr);
  return outcome.stdout.trim();
}

function onlyMutant(id, program) {
  const sites = findSites(program, OPERATORS.filter((operator) => operator.id === id));
  assert.equal(sites.length, 1);
  return applySite(program, sites[0]);
}

const cases = [
  {
    id: 'day-arithmetic-as-24h',
    program: "const d = new Date('2026-03-07T12:00:00'); d.setDate(d.getDate() + 1); console.log(d.getHours());",
    zone: 'America/New_York',
    original: '12',
    mutated: '13',
    quietZone: 'Asia/Tokyo',
  },
  {
    id: 'day-arithmetic-as-24h',
    program: "const d = new Date('2026-03-07T12:00:00'); console.log(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, d.getHours()).getHours());",
    zone: 'America/New_York',
    original: '12',
    mutated: '13',
    quietZone: 'Asia/Tokyo',
  },
  {
    id: 'year-getter-local-to-utc',
    program: "console.log(new Date('2025-12-31T20:00:00Z').getFullYear());",
    zone: 'Asia/Tokyo',
    original: '2026',
    mutated: '2025',
    quietZone: 'America/New_York',
  },
  {
    id: 'month-add-without-clamp',
    program: 'const d = new Date(2026, 0, 31); const day = d.getDate(); d.setMonth(d.getMonth() + 1); if (d.getDate() < day) d.setDate(0); console.log(d.getMonth(), d.getDate());',
    zone: 'UTC',
    original: '1 28',
    mutated: '2 3',
  },
  {
    id: 'day-boundary-in-utc',
    program: "const d = new Date('2026-06-15T03:00:00Z'); d.setHours(0, 0, 0, 0); console.log(d.toISOString());",
    zone: 'Asia/Tokyo',
    original: '2026-06-14T15:00:00.000Z',
    mutated: '2026-06-15T00:00:00.000Z',
    quietZone: 'UTC',
  },
  {
    id: 'iso-slice-for-local-date',
    program: "const d = new Date('2026-06-15T03:00:00Z'); console.log(d.toLocaleDateString('en-CA'));",
    zone: 'America/Los_Angeles',
    original: '2026-06-14',
    mutated: '2026-06-15',
    quietZone: 'Asia/Tokyo',
  },
];

for (const { id, program, zone, original, mutated, quietZone } of cases) {
  test(`${id} changes real Date behaviour in ${zone}`, () => {
    const mutant = onlyMutant(id, program);
    assert.equal(evaluate(zone, program), original);
    assert.equal(evaluate(zone, mutant), mutated);
    if (quietZone) assert.equal(evaluate(quietZone, mutant), evaluate(quietZone, program));
  });
}
