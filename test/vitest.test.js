import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { vitestAdapter, vitestCommand, findVitest, parseVitestReport } from '../dist/adapters/vitest.js';
import { detectAdapter } from '../dist/adapters/index.js';
import { namePattern } from '../dist/adapters/types.js';
import { runScenario } from '../dist/runner.js';
import { buildScenarios } from '../dist/scenarios.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const scenario = (zone) => buildScenarios({ zones: [zone], categories: ['early'], year: 2026 })[0];
const V5 = { bin: '/v/vitest.mjs', major: 5 };

// What tzfuzz adds after the script's own args.
const OURS = [
  '--reporter=json', '--outputFile=/r.json', '--pool=forks', '--coverage.enabled=false',
  '--retry=0', '--bail=0', '--sequence.shuffle=false', '--no-cache',
];

test('vitestCommand: run, the script args, then tzfuzz flags', () => {
  assert.deepEqual(vitestCommand('vitest', '/r.json', V5), {
    args: ['/v/vitest.mjs', 'run', ...OURS, '--no-fsModuleCache'],
    env: {},
  });
  const { args, env } = vitestCommand('TZ=UTC vitest run --config vitest.unit.ts --project node src/', '/r.json', V5);
  assert.deepEqual(args.slice(0, 7), ['/v/vitest.mjs', 'run', '--config', 'vitest.unit.ts', '--project', 'node', 'src/']);
  assert.deepEqual(env, { TZ: 'UTC' });
  // Watch-style subcommands and flags all become `run`.
  for (const script of ['vitest watch', 'vitest dev', 'vitest --run', 'vitest --watch', 'node_modules/.bin/vitest run']) {
    assert.deepEqual(vitestCommand(script, '/r.json', V5).args, ['/v/vitest.mjs', 'run', ...OURS, '--no-fsModuleCache'], script);
  }
});

test('vitestCommand: the project flags tzfuzz sets itself are removed, since Vitest throws on duplicates', () => {
  const script =
    'vitest run --pool=threads --reporter verbose --reporter=dot --outputFile out.json --outputFile.json=x.json ' +
    '--coverage --coverage.provider=v8 --no-coverage --cache --no-cache --fsModuleCache -u --update new --update=all --watch --ui -t "keep me"';
  assert.deepEqual(vitestCommand(script, '/r.json', V5).args, ['/v/vitest.mjs', 'run', '-t', 'keep me', ...OURS, '--no-fsModuleCache']);
});

test('vitestCommand: flags that would give partial or varying results are removed', () => {
  // --bail leaves later tests pending, --retry can hide a failure, --shard and --changed run a
  // subset, --sequence.* changes the order. tzfuzz sets --retry=0, --bail=0 and the order itself.
  const script =
    'vitest run --bail=1 --bail 2 --retry=3 --retry 1 --shard=1/3 --shard 2/3 --changed --changed=main ' +
    '--changed HEAD~1 --sequence.shuffle --sequence.seed=5 src/';
  assert.deepEqual(vitestCommand(script, '/r.json', V5).args, ['/v/vitest.mjs', 'run', 'src/', ...OURS, '--no-fsModuleCache']);
});

test('vitestCommand: browser mode is rejected, since TZ and the clock do not reach a real browser', () => {
  for (const script of ['vitest --browser', 'vitest --browser=chromium', 'vitest run --browser.enabled=true']) {
    assert.throws(() => vitestCommand(script, '/r.json', V5), /browser mode/, script);
  }
});

test('vitestAdapter.command: a config that enables browser mode is rejected, unless a --project may leave it out', () => {
  const made = [];
  const project = (script, config) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tzfuzz-browser-'));
    made.push(dir);
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: script } }));
    for (const [name, text] of Object.entries(config)) writeFileSync(path.join(dir, name), text);
    return dir;
  };
  try {
    const enabled = "export default { test: { browser: { provider: 'playwright', enabled: true } } };";
    const disabled = "export default { test: { browser: { enabled: false }, environment: 'node' } };";
    assert.throws(() => vitestAdapter.command({ dir: project('vitest run', { 'vitest.config.js': enabled }) }), /Vitest browser mode is not supported/);
    assert.throws(() => vitestAdapter.command({ dir: project('vitest run --config my.js', { 'my.js': enabled }) }), /Vitest browser mode is not supported/);
    assert.throws(() => vitestAdapter.command({ dir: project('vitest run', { 'vitest.config.js': disabled }) }), /Vitest isn't installed/);
    assert.throws(() => vitestAdapter.command({ dir: project('vitest run --project unit', { 'vitest.config.js': enabled }) }), /Vitest isn't installed/);
  } finally {
    for (const dir of made) rmSync(dir, { recursive: true, force: true });
  }
});

test('vitestCommand: --no-fsModuleCache only for Vitest 5+, since 3 and 4 reject it', () => {
  assert.ok(vitestCommand('vitest', '/r.json', V5).args.includes('--no-fsModuleCache'));
  assert.ok(!vitestCommand('vitest', '/r.json', { ...V5, major: 4 }).args.includes('--no-fsModuleCache'));
  assert.ok(!vitestCommand('vitest', '/r.json', { ...V5, major: 3 }).args.includes('--no-fsModuleCache'));
});

test('vitestCommand: scripts tzfuzz cannot run throw', () => {
  const cases = [
    ['vitest related src/a.ts', /isn't a normal test run/],
    ['vitest bench', /isn't a normal test run/],
    ['jest', /isn't "vitest …"/],
    ['npx vitest', /isn't "vitest …"/],
    ['vitest run && echo ok', /without a shell/],
  ];
  for (const [script, error] of cases) assert.throws(() => vitestCommand(script, '/r.json', V5), error, script);
});

test('findVitest: the project’s own install, with its version', () => {
  const found = findVitest(fixture('vitest-basic'));
  assert.match(found.bin, /[\\/]node_modules[\\/]vitest[\\/]vitest\.mjs$/);
  assert.match(found.version, /^5\./);
  assert.equal(found.major, 5);
  assert.throws(() => findVitest(tmpdir()), /Vitest isn't installed/);
});

test('parseVitestReport: statuses, names, load failures and hook failures', () => {
  const report = {
    testResults: [
      {
        name: '/p/a.test.js',
        status: 'failed',
        assertionResults: [
          { ancestorTitles: ['labs'], title: 'open', fullName: 'labs open', status: 'passed', failureMessages: [] },
          { ancestorTitles: [], title: 'broken', fullName: 'broken', status: 'failed', failureMessages: ['Error: no'] },
          ...['skipped', 'pending', 'todo', 'disabled'].map((status) => ({ title: status, fullName: status, status, failureMessages: [] })),
        ],
      },
      { name: '/p/load.test.js', status: 'failed', message: 'broken at import', assertionResults: [] },
      { name: '/p/hook.test.js', status: 'failed', message: '', assertionResults: [{ title: 'ok', fullName: 'ok', status: 'passed' }] },
      { name: '/p/empty.test.js', status: 'passed', assertionResults: [] },
    ],
  };
  const r = (file, suites, title, kind, status, message) => ({
    file, name: [...suites, title].join(' '), suites, title, kind, status, ...(message === undefined ? {} : { message }),
  });
  assert.deepEqual(parseVitestReport(JSON.stringify(report)), [
    r('/p/a.test.js', ['labs'], 'open', 'test', 'passed'),
    r('/p/a.test.js', [], 'broken', 'test', 'failed', 'Error: no'),
    r('/p/a.test.js', [], 'skipped', 'test', 'skipped'),
    r('/p/a.test.js', [], 'pending', 'test', 'skipped'),
    r('/p/a.test.js', [], 'todo', 'test', 'skipped'),
    r('/p/a.test.js', [], 'disabled', 'test', 'skipped'),
    r('/p/load.test.js', [], '(file)', 'file', 'failed', 'broken at import'),
    r('/p/hook.test.js', [], 'ok', 'test', 'passed'),
    r('/p/hook.test.js', [], '(hook)', 'hook', 'failed', "a hook failed (Vitest's report doesn't say which)"),
  ]);
  assert.throws(() => parseVitestReport('{}'), /no "testResults"/);
});

test('detectAdapter: picks the runner from the test script', () => {
  assert.equal(detectAdapter(fixture('vitest-basic')).name, 'vitest');
  assert.equal(detectAdapter(fixture('node-basic')).name, 'node:test');
  assert.equal(detectAdapter(ROOT).name, 'node:test');
  const dir = mkdtempSync(path.join(tmpdir(), 'tzfuzz-detect-'));
  try {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }));
    assert.throws(() => detectAdapter(dir), /can't tell how to run the tests/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runScenario with Vitest: the Dandy check passes at UTC 00:30 and fails at Tokyo 00:30', async () => {
  const dir = fixture('vitest-basic');
  const utc = await runScenario(dir, vitestAdapter, scenario('UTC'));
  const tokyo = await runScenario(dir, vitestAdapter, scenario('Asia/Tokyo'));
  const want = {
    'test/dates.test.js > always passes': 'passed',
    'test/dates.test.js > labs holidays today in UTC is today locally': 'passed',
    'test/dates.test.js > skipped one': 'skipped',
    'test/dates.test.js > todo one': 'skipped',
    'test/dates.test.js > same name': 'passed',
    'test/dates.test.js > same name #2': 'passed',
    // The config sets retry: 2, which would rerun this and hide the failure. tzfuzz sets --retry=0.
    'test/dates.test.js > fails once, so a retry would hide it': 'failed',
    // CI=1: a missing snapshot fails instead of being written.
    'test/dates.test.js > has no stored snapshot': 'failed',
    'test/hook.test.js > cleanup tidies up': 'passed',
    'test/hook.test.js > (hook)': 'failed',
  };
  // The fixture's config uses the vmThreads pool, which the fake clock can't reach, and bail: 1,
  // which would leave every test after the first failure pending. The Tokyo failure only shows up
  // because tzfuzz forces forks, and all of these results exist only because it sets --bail=0.
  for (const [run, dandy] of [[utc, 'passed'], [tokyo, 'failed']]) {
    assert.equal(run.status, 'ok', run.error);
    const got = Object.fromEntries(run.tests.map((t) => [t.id, t.status]));
    assert.deepEqual(got, { ...want, 'test/dates.test.js > labs holidays today in UTC is today locally': dandy });
  }
  for (const run of [utc, tokyo]) assert.equal(run.zoneOverride, null);
  const dandy = tokyo.tests.find((t) => t.name === 'labs holidays today in UTC is today locally');
  assert.match(dandy.message, /expected '2026-06-14' to be '2026-06-15'/);
  // Nothing was written into the project: no snapshots, no module cache.
  for (const written of ['test/__snapshots__', 'node_modules']) {
    assert.ok(!existsSync(path.join(dir, written)), `${written} was written`);
  }
});

test('runScenario with Vitest: a file that fails to load is a (file) failure with its real message', async () => {
  const run = await runScenario(fixture('vitest-load-error'), vitestAdapter, scenario('UTC'));
  assert.equal(run.status, 'ok', run.error);
  assert.deepEqual(run.tests.map((t) => [t.id, t.status, t.message]), [['test/throws.test.js > (file)', 'failed', 'broken at import']]);
});

test('runScenario with Vitest: a project that pins TZ is reported for the whole run', async () => {
  // test.env makes workers start with TZ=UTC; a setup file changes it inside each worker, after
  // the register has loaded. The tests only read a fixed date. Vitest workers run many files, so
  // the override can't be pinned to one file.
  for (const name of ['vitest-zone-env', 'vitest-zone-setup']) {
    const run = await runScenario(fixture(name), vitestAdapter, scenario('Asia/Tokyo'));
    assert.equal(run.status, 'ok', run.error);
    assert.deepEqual(run.zoneOverride, { scope: 'run' }, name);
    assert.deepEqual(run.warnings, ['the project sets TZ to "UTC" during the run, so tests ran in "UTC" instead of "Asia/Tokyo"'], name);
  }
});

test('runScenario with Vitest: a TZ pin in one file marks only that file, and the other file still fails per zone', async () => {
  const run = await runScenario(fixture('vitest-zone-mixed'), vitestAdapter, scenario('Asia/Tokyo'));
  assert.equal(run.status, 'ok', run.error);
  assert.deepEqual(run.zoneOverride, { scope: 'files', files: ['test/pins.test.js'] });
  const got = Object.fromEntries(run.tests.map((t) => [t.id, t.status]));
  assert.deepEqual(got, { 'test/pins.test.js > reads a fixed date': 'passed', 'test/plain.test.js > utc date is the local date': 'failed' });
});

test('runScenario with Vitest: files sharing a process (isolate: false) can not be told apart, so the whole run counts', async () => {
  const run = await runScenario(fixture('vitest-zone-shared'), vitestAdapter, scenario('Asia/Tokyo'));
  assert.equal(run.status, 'ok', run.error);
  assert.deepEqual(run.zoneOverride, { scope: 'run' });
});

// Re-running single results (`only`).

test('vitestCommand with only: -t and the file filter, with the script’s own -t removed', () => {
  const target = { kind: 'test', suites: ['labs'], title: 'open', file: 'test/a.test.js' };
  const { args } = vitestCommand('vitest run -t keep --testNamePattern=also --config c.ts', '/r.json', V5, target);
  assert.deepEqual(args, ['/v/vitest.mjs', 'run', '--config', 'c.ts', ...OURS, '--no-fsModuleCache', '-t', namePattern(target), 'test/a.test.js']);
  // A hook result has no name to filter on: its whole file runs.
  const hook = vitestCommand('vitest run', '/r.json', V5, { kind: 'hook', suites: [], title: '(hook)', file: 'test/h.test.js' });
  assert.deepEqual(hook.args.slice(-2), ['--no-fsModuleCache', 'test/h.test.js']);
  // A normal run keeps the script's own -t.
  assert.deepEqual(vitestCommand('vitest run -t keep', '/r.json', V5).args.slice(2, 4), ['-t', 'keep']);
});

test('runScenario with only: each Vitest result re-runs on its own', async () => {
  // The fixture's script has its own `-t .`, so a re-run must remove it or Vitest throws.
  const dir = fixture('vitest-only');
  const full = await runScenario(dir, vitestAdapter, scenario('UTC'));
  assert.equal(full.status, 'ok', full.error);
  assert.deepEqual(full.tests.map((t) => t.id).sort(), [
    'test/a.test.js > labs (2026) [eu] parses 2026-03-10 at 00:00 *exactly*? $5 + tax.',
    'test/a.test.js > same name',
    'test/a.test.js > same name #2',
    'test/b.test.js > same name',
  ]);
  for (const target of full.tests) {
    const one = await runScenario(dir, vitestAdapter, scenario('UTC'), { only: target });
    assert.equal(one.status, 'ok', `${target.id}: ${one.error}`);
    assert.deepEqual(one.tests.map((t) => [t.id, t.status]), [[target.id, target.status]]);
  }
  const hookRun = await runScenario(fixture('vitest-basic'), vitestAdapter, scenario('UTC'));
  const hook = hookRun.tests.find((t) => t.kind === 'hook');
  const one = await runScenario(fixture('vitest-basic'), vitestAdapter, scenario('UTC'), { only: hook });
  assert.deepEqual(one.tests.map((t) => [t.id, t.status]), [['test/hook.test.js > (hook)', 'failed']]);
});
