import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { clockFromEnv } from '../dist/clock/env.js';

const AT = Date.UTC(2026, 2, 8, 7, 0); // 2026-03-08T07:00Z, which is 16:00 in Tokyo
const NOW = '2026-03-08T07:00:00Z';

// clockFromEnv: the parsing rules, without starting a process.

test('clockFromEnv: unset or empty TZFUZZ_NOW means no fake clock', () => {
  assert.equal(clockFromEnv({}), undefined);
  assert.equal(clockFromEnv({ TZFUZZ_NOW: '' }), undefined);
  assert.equal(clockFromEnv({ TZFUZZ_NOW: '  ' }), undefined);
});

test('clockFromEnv: epoch ms, Z and offsets all give the same instant', () => {
  const values = [
    String(AT),
    NOW,
    '2026-03-08T07:00Z',
    '2026-03-08T07:00:00.000Z',
    '2026-03-08T16:00:00+09:00',
    '2026-03-08T02:00:00-05:00',
  ];
  for (const value of values) {
    assert.deepEqual(clockFromEnv({ TZFUZZ_NOW: value }), { now: AT, tick: true }, value);
  }
});

test('clockFromEnv: digits only are always epoch ms, never a year', () => {
  assert.equal(clockFromEnv({ TZFUZZ_NOW: '2026' }).now, 2026);
  assert.equal(clockFromEnv({ TZFUZZ_NOW: '-1000' }).now, -1000);
});

test('clockFromEnv: rejects strings that depend on TZ, and impossible instants', () => {
  const bad = [
    '2026-03-08T07:00', // no offset: local time
    '2026-03-08', // date only
    'March 8 2026',
    'garbage',
    '2026-13-01T00:00Z',
    '2026-02-30T00:00Z', // Date.parse would roll this to Mar 2
    '2026-02-29T00:00Z', // 2026 isn't a leap year
    '99999999999999999', // outside Date's range
  ];
  for (const value of bad) {
    assert.throws(() => clockFromEnv({ TZFUZZ_NOW: value }), /tzfuzz: TZFUZZ_NOW/, value);
  }
  assert.equal(clockFromEnv({ TZFUZZ_NOW: '2028-02-29T12:00Z' }).now, Date.UTC(2028, 1, 29, 12));
});

test('clockFromEnv: TZFUZZ_TICK=0 freezes, 1 or unset ticks, anything else throws', () => {
  assert.equal(clockFromEnv({ TZFUZZ_NOW: NOW, TZFUZZ_TICK: '0' }).tick, false);
  assert.equal(clockFromEnv({ TZFUZZ_NOW: NOW, TZFUZZ_TICK: '1' }).tick, true);
  assert.equal(clockFromEnv({ TZFUZZ_NOW: NOW }).tick, true);
  assert.throws(() => clockFromEnv({ TZFUZZ_NOW: NOW, TZFUZZ_TICK: 'false' }), /tzfuzz: TZFUZZ_TICK/);
});

test('clockFromEnv: a misspelled TZ name throws instead of silently becoming UTC', () => {
  // Node runs all of these as UTC.
  for (const tz of ['Asia/Tokio', 'Tokyo', 'Mars/Base', '::Asia/Tokyo']) {
    assert.throws(() => clockFromEnv({ TZFUZZ_NOW: NOW, TZ: tz }), /tzfuzz: TZ=.*IANA name like Asia\/Tokyo/, tz);
  }
  // Without TZFUZZ_NOW it isn't a tzfuzz run, so TZ is left alone.
  assert.equal(clockFromEnv({ TZ: 'Asia/Tokio' }), undefined);
});

test('clockFromEnv: TZ forms Node runs correctly are accepted, even ones Intl cannot name', () => {
  for (const tz of ['Asia/Tokyo', 'UTC', ':Asia/Tokyo', ':/etc/localtime', '/usr/share/zoneinfo/Asia/Tokyo', 'JST-9', 'EST5EDT', 'Etc/GMT-9']) {
    assert.ok(clockFromEnv({ TZFUZZ_NOW: NOW, TZ: tz }), tz);
  }
});

// End to end: real child processes.

const REGISTER = new URL('../dist/clock/register.js', import.meta.url).href;
// One line that shows the clock, the zone and the Intl patch together.
const PRINT =
  'console.log(JSON.stringify({ iso: new Date().toISOString(), hour: new Date().getHours(), ' +
  'day: new Intl.DateTimeFormat("en-US").format(), now: Date.now() }))';

function run(args, env) {
  return spawnSync(process.execPath, args, {
    // Start clean, so tzfuzz settings in this process's env can't leak into the child.
    env: {
      ...process.env,
      NODE_OPTIONS: undefined,
      TZFUZZ_NOW: undefined,
      TZFUZZ_TICK: undefined,
      TZ: 'Asia/Tokyo',
      ...env,
    },
    encoding: 'utf8',
  });
}

function printed(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('--import register fakes the clock in a child process, in its TZ', () => {
  const out = printed(run(['--import', REGISTER, '-e', PRINT], { TZFUZZ_NOW: NOW }));
  assert.match(out.iso, /^2026-03-08T07:00/);
  assert.equal(out.hour, 16);
  assert.equal(out.day, '3/8/2026');
});

test('NODE_OPTIONS carries the clock to grandchild processes', () => {
  const spawnGrandchild =
    "const { execFileSync } = require('node:child_process'); " +
    `process.stdout.write(execFileSync(process.execPath, ['-e', ${JSON.stringify(PRINT)}]));`;
  const out = printed(run(['-e', spawnGrandchild], { NODE_OPTIONS: `--import ${REGISTER}`, TZFUZZ_NOW: NOW }));
  assert.match(out.iso, /^2026-03-08T07:00/);
  assert.equal(out.hour, 16);
});

test('epoch ms and an offset give exactly the same instant, and TZFUZZ_TICK=0 freezes it', () => {
  for (const value of [String(AT), '2026-03-08T16:00:00+09:00']) {
    const out = printed(run(['--import', REGISTER, '-e', PRINT], { TZFUZZ_NOW: value, TZFUZZ_TICK: '0' }));
    assert.equal(out.now, AT, value);
  }
});

test('without TZFUZZ_NOW the child keeps the real clock', () => {
  const out = printed(run(['--import', REGISTER, '-e', PRINT], {}));
  assert.ok(Math.abs(out.now - Date.now()) < 10_000);
});

test('a leading colon and a POSIX rule really run as Tokyo with the fake clock', () => {
  for (const tz of [':Asia/Tokyo', 'JST-9']) {
    const out = printed(run(['--import', REGISTER, '-e', PRINT], { TZFUZZ_NOW: NOW, TZ: tz }));
    assert.match(out.iso, /^2026-03-08T07:00/, tz);
    assert.equal(out.hour, 16, tz);
  }
});

test('worker threads do NOT get the clock, but do get TZ (known limitation, see Section 4)', () => {
  const startWorker =
    "const { Worker } = require('node:worker_threads'); " +
    `new Worker(${JSON.stringify(PRINT)}, { eval: true });`;
  const out = printed(run(['-e', startWorker], { NODE_OPTIONS: `--import ${REGISTER}`, TZFUZZ_NOW: NOW }));
  // If this fails, a newer Node runs --import in workers too: revisit the Section 4 worker plan.
  assert.ok(Math.abs(out.now - Date.now()) < 10_000, `worker saw ${out.iso}`);
  // TZ is process-wide, so the worker runs in Tokyo at the real time: a mixed state.
  assert.equal(out.hour, (new Date(out.now).getUTCHours() + 9) % 24);
});

test('a bad TZFUZZ_NOW or TZ stops the child before any of its code runs', () => {
  const envs = [
    { TZFUZZ_NOW: 'garbage' },
    { TZFUZZ_NOW: '2026-03-08T07:00' },
    { TZFUZZ_NOW: NOW, TZ: 'Asia/Tokio' },
  ];
  for (const env of envs) {
    const result = run(['--import', REGISTER, '-e', 'console.log("ran")'], env);
    assert.notEqual(result.status, 0, JSON.stringify(env));
    assert.match(result.stderr, /tzfuzz:/);
    assert.equal(result.stdout, '');
  }
});
