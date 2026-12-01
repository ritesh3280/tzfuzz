import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ZONES } from '../dist/scenarios.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const formatters = new Map();
function parts(instant, zone) {
  if (!formatters.has(zone)) {
    formatters.set(zone, new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', timeZoneName: 'longOffset',
    }));
  }
  const values = Object.fromEntries(formatters.get(zone).formatToParts(instant).map((p) => [p.type, p.value]));
  const offset = /GMT(?:([+-])(\d{2}):(\d{2}))?/.exec(values.timeZoneName);
  return {
    year: Number(values.year), month: Number(values.month), day: Number(values.day), hour: Number(values.hour),
    offsetMinutes: offset[1] ? (offset[1] === '-' ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3])) : 0,
  };
}

const dateKey = ({ year, month, day }) => `${year}-${month}-${day}`;
const nextDateKey = ({ year, month, day }) => {
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return `${next.getUTCFullYear()}-${next.getUTCMonth() + 1}-${next.getUTCDate()}`;
};

const PLANTED = {
  'test/schedule.test.ts > lab schedule is closed on a holiday': (zone) => (t) => dateKey(parts(t, zone)) !== dateKey(parts(t, 'UTC')),
  'test/schedule.test.ts > lab schedule tomorrow is the same time tomorrow': (zone) => (t) => {
    const now = parts(t, zone);
    const later = parts(t + DAY, zone);
    return dateKey(later) !== nextDateKey(now) || later.hour !== now.hour;
  },
  'test/schedule.test.ts > lab schedule reads the due day from a date': (zone) => () => parts(Date.UTC(2026, 2, 10), zone).day !== 10,
};

function oracleWindow(fails, failing) {
  const onGrid = Math.floor(failing / MINUTE) * MINUTE;
  let start = onGrid;
  while (fails(start - MINUTE)) start -= MINUTE;
  let end = onGrid + MINUTE;
  while (fails(end)) end += MINUTE;
  return { start, end };
}

const withoutColors = (text) => text.replace(/\u001b\[[0-9;]*m/g, '');
const sh = (command) => spawnSync('sh', ['-c', command], { encoding: 'utf8', timeout: 120_000, env: { PATH: process.env.PATH, HOME: process.env.HOME } });

test('demo: tzfuzz finds exactly the three planted bugs, with windows and zones an Intl oracle agrees with', () => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'tzfuzz-demo-')), 'demo');
  const skipped = new Set(['node_modules', '.tzfuzz']);
  cpSync(path.join(ROOT, 'examples/demo'), dir, { recursive: true, filter: (source) => !skipped.has(path.basename(source)) });
  symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  try {
    const run = spawnSync(process.execPath, [path.join(ROOT, 'dist/cli.js'), dir, '--zones', 'America/New_York,Asia/Tokyo', '--year', '2026'], {
      encoding: 'utf8', timeout: 300_000,
    });
    assert.equal(run.status, 1, `expected exit 1 (new failures)\n${run.stdout}\n${run.stderr}`);
    const report = JSON.parse(readFileSync(path.join(dir, '.tzfuzz/report.json'), 'utf8'));
    assert.deepEqual(report.sweep.baseline.excluded, []);
    assert.deepEqual(report.sweep.failuresByTestId.map((f) => f.test.id), Object.keys(PLANTED).sort());
    assert.ok(report.sweep.failuresByTestId.every((f) => f.scenariosInOrder.some((s) => s.confirmation === 'confirmed')));
    assert.equal(report.shrunk.length, 3);

    for (const shrunk of report.shrunk) {
      const id = shrunk.test.id;
      assert.equal(shrunk.outcome, 'shrunk', id);
      assert.equal(shrunk.stopped, undefined, id);
      const zone = shrunk.start.zone;
      const fails = PLANTED[id](zone);
      assert.ok(fails(shrunk.start.instant), `${id}: the oracle must agree the start fails`);

      if (id.endsWith('reads the due day from a date')) {
        assert.equal(shrunk.window.kind, 'zone-only', id);
      } else {
        const { start, end } = oracleWindow(fails, shrunk.start.instant);
        assert.equal(shrunk.window.kind, 'time-dependent', id);
        assert.deepEqual([shrunk.window.firstFailingInstant, shrunk.window.firstPassingInstantAfter], [start, end], id);
      }

      const zones = shrunk.zones.zones;
      assert.deepEqual(zones.map((z) => z.zone), [...new Set([...DEFAULT_ZONES, zone])].sort(), id);
      for (const z of zones) {
        if (z.status === 'not applicable') continue;
        assert.equal(z.offsetMinutes, parts(z.instant, z.zone).offsetMinutes, `${id} ${z.zone} offset`);
        assert.equal(z.status, PLANTED[id](z.zone)(z.instant) ? 'failed' : 'passed', `${id} ${z.zone}`);
      }

      const failing = zones.filter((z) => z.status === 'failed');
      const applicable = zones.filter((z) => z.status !== 'not applicable');
      if (id.endsWith('tomorrow is the same time tomorrow')) {
        assert.equal(failing.length, applicable.length, id);
        assert.equal(shrunk.zones.summary, 'every-zone', id);
      } else {
        assert.ok(applicable.every((z) => (z.status === 'failed') === (z.offsetMinutes < 0)), id);
        assert.equal(shrunk.zones.summary, 'behind-utc', id);
      }

      const repro = sh(shrunk.repro);
      assert.match(withoutColors(repro.stdout + repro.stderr), new RegExp(`× ${shrunk.test.title}`), `${id}: the repro shows the test failing`);
    }

    const dst = report.shrunk.find((s) => s.test.id.endsWith('tomorrow is the same time tomorrow'));
    const change = (() => {
      for (let t = dst.window.firstFailingInstant; t < dst.window.firstFailingInstant + 2 * DAY; t += MINUTE) {
        if (parts(t, dst.start.zone).offsetMinutes !== parts(t - MINUTE, dst.start.zone).offsetMinutes) return t;
      }
      return null;
    })();
    assert.equal(dst.window.firstPassingInstantAfter, change);
    assert.equal(dst.window.firstPassingInstantAfter - dst.window.firstFailingInstant, DAY);
  } finally {
    rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});
