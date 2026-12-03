import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const evalDir = path.dirname(fileURLToPath(import.meta.url));

const checks = [
  {
    mutant: 'cron-schedule#4',
    instant: '2020-01-31T15:00:00Z',
    original: 'new Date(INSTANT).getMonth()',
    mutated: 'new Date(INSTANT).getUTCMonth()',
    killedZone: 'Asia/Tokyo',
    quietZone: 'America/Los_Angeles',
  },
  {
    mutant: 'cron-schedule#5',
    instant: '2020-01-01T03:00:00Z',
    original: 'new Date(INSTANT).getUTCFullYear()',
    mutated: 'new Date(INSTANT).getFullYear()',
    killedZone: 'America/Los_Angeles',
    quietZone: 'Asia/Tokyo',
  },
  {
    mutant: 'cron-schedule#1',
    instant: '2026-06-15T12:00:00Z',
    original: 'new Date(INSTANT).getHours()',
    mutated: 'new Date(INSTANT).getUTCHours()',
    killedZone: 'Asia/Tokyo',
    quietZone: 'UTC',
  },
];

function evaluate(zone, template, instant) {
  const expression = template.split('INSTANT').join(JSON.stringify(instant));
  const outcome = spawnSync(process.execPath, ['-p', expression], { env: { ...process.env, TZ: zone }, encoding: 'utf8' });
  return outcome.stdout.trim();
}

const results = checks.map((check) => ({
  mutant: check.mutant,
  expression: `${check.original} -> ${check.mutated}`.split('INSTANT').join(JSON.stringify(check.instant)),
  killedZone: check.killedZone,
  killedOriginal: evaluate(check.killedZone, check.original, check.instant),
  killedMutated: evaluate(check.killedZone, check.mutated, check.instant),
  quietZone: check.quietZone,
  quietOriginal: evaluate(check.quietZone, check.original, check.instant),
  quietMutated: evaluate(check.quietZone, check.mutated, check.instant),
}));

writeFileSync(path.join(evalDir, 'hand-verification.json'), `${JSON.stringify(results, null, 2)}\n`);
for (const result of results) console.log(JSON.stringify(result));
