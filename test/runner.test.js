import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { scenarioEnv, runScenario } from '../dist/runner.js';
import { parseScript } from '../dist/adapters/script.js';
import { nodeTestAdapter, nodeTestCommand } from '../dist/adapters/node-test.js';
import { buildScenarios } from '../dist/scenarios.js';

const REGISTER = new URL('../dist/clock/register.js', import.meta.url).href;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const scenario = (zone, category) => buildScenarios({ zones: [zone], categories: [category], year: 2026 })[0];
const TOKYO_EARLY = scenario('Asia/Tokyo', 'early'); // local 00:30, still the previous day in UTC
const UTC_EARLY = scenario('UTC', 'early');
const byId = (run) => Object.fromEntries(run.tests.map((t) => [t.id, t]));

// scenarioEnv: the environment for one run.

test('scenarioEnv: a scenario sets the zone, the clock and CI, with the register first', () => {
  const env = scenarioEnv(TOKYO_EARLY, { PATH: '/bin', NODE_OPTIONS: '--enable-source-maps' });
  assert.equal(env.TZ, 'Asia/Tokyo');
  assert.equal(env.TZFUZZ_NOW, String(TOKYO_EARLY.instant));
  assert.equal(env.TZFUZZ_TICK, '1');
  assert.equal(env.CI, '1');
  assert.equal(env.NODE_OPTIONS, `--import ${REGISTER} --enable-source-maps`);
  assert.equal(env.PATH, '/bin');
  assert.equal(scenarioEnv(TOKYO_EARLY, {}).NODE_OPTIONS, `--import ${REGISTER}`);
  // Frozen scenarios (1 ms before a boundary) get TZFUZZ_TICK=0.
  assert.equal(scenarioEnv(scenario('UTC', 'before-midnight'), {}).TZFUZZ_TICK, '0');
  // The zone check gets the scenario's zone and a report file, only when a report file is given.
  const checked = scenarioEnv(TOKYO_EARLY, {}, {}, '/tmp/zone-report.jsonl');
  assert.equal(checked.TZFUZZ_ZONE, 'Asia/Tokyo');
  assert.equal(checked.TZFUZZ_REPORT, '/tmp/zone-report.jsonl');
  assert.equal(scenarioEnv(TOKYO_EARLY, {}).TZFUZZ_ZONE, undefined);
  assert.equal(scenarioEnv(null, {}, {}, '/tmp/zone-report.jsonl').TZFUZZ_ZONE, undefined);
});

test('scenarioEnv: settings a parent tzfuzz left behind are removed, and the base is not changed', () => {
  const base = {
    TZ: 'Europe/Paris',
    TZFUZZ_NOW: '1',
    TZFUZZ_TICK: '0',
    NODE_OPTIONS: '--import file:///old/place/dist/clock/register.js --enable-source-maps',
  };
  const env = scenarioEnv(UTC_EARLY, base);
  assert.equal(env.NODE_OPTIONS, `--import ${REGISTER} --enable-source-maps`);
  const baseline = scenarioEnv(null, base);
  assert.equal(baseline.TZFUZZ_NOW, undefined);
  assert.equal(baseline.TZFUZZ_TICK, undefined);
  assert.equal(baseline.NODE_OPTIONS, '--enable-source-maps');
  assert.equal(baseline.TZ, 'Europe/Paris'); // the baseline keeps the user's own zone
  assert.equal(baseline.CI, '1');
  assert.equal(scenarioEnv(null, { TZFUZZ_NOW: '1' }).NODE_OPTIONS, undefined);
  // Set by node:test in its own test processes, like the one running this test. A nested
  // `node --test` that inherits it streams to its parent and never runs tzfuzz's reporter.
  assert.equal(scenarioEnv(UTC_EARLY, { NODE_TEST_CONTEXT: 'child-v8' }).NODE_TEST_CONTEXT, undefined);
  assert.equal(base.TZFUZZ_NOW, '1');
  assert.match(base.NODE_OPTIONS, /\/old\/place\//);
});

test("scenarioEnv: the test script's variables, with its TZ kept only for the baseline", () => {
  const script = { TZ: 'UTC', NODE_OPTIONS: '--max-old-space-size=4096', TZFUZZ_NOW: '5' };
  assert.equal(scenarioEnv(null, { TZ: 'Europe/Paris' }, script).TZ, 'UTC');
  assert.equal(scenarioEnv(TOKYO_EARLY, { TZ: 'Europe/Paris' }, script).TZ, 'Asia/Tokyo');
  assert.equal(scenarioEnv(TOKYO_EARLY, {}, script).NODE_OPTIONS, `--import ${REGISTER} --max-old-space-size=4096`);
  assert.equal(scenarioEnv(TOKYO_EARLY, {}, script).TZFUZZ_NOW, String(TOKYO_EARLY.instant));
});

// parseScript and the node:test command.

test('parseScript: plain commands, quotes, env assignments and cross-env', () => {
  const cases = [
    ['node --test', {}, 'node', ['--test']],
    ['node --test "test/*.test.js"', {}, 'node', ['--test', 'test/*.test.js']],
    ["node --import tsx --test 'src/**/*.test.ts'", {}, 'node', ['--import', 'tsx', '--test', 'src/**/*.test.ts']],
    ['node --test test/a\\ b.test.js', {}, 'node', ['--test', 'test/a b.test.js']],
    ["node --test '$HOME/x'", {}, 'node', ['--test', '$HOME/x']], // single quotes keep $ literal
    ['TZ=UTC node --test', { TZ: 'UTC' }, 'node', ['--test']],
    ['TZ="America/New_York" node --test', { TZ: 'America/New_York' }, 'node', ['--test']],
    [
      'cross-env TZ=UTC NODE_OPTIONS="--max-old-space-size=4096" vitest run',
      { TZ: 'UTC', NODE_OPTIONS: '--max-old-space-size=4096' },
      'vitest',
      ['run'],
    ],
  ];
  for (const [script, env, command, args] of cases) {
    assert.deepEqual(parseScript(script), { env, command, args }, script);
  }
});

test('parseScript: anything that needs a real shell throws, naming the reason', () => {
  const bad = [
    'npm run build && node --test',
    'node --test || true',
    'node --test | tee out',
    'node --test > out.txt',
    'node --test; echo done',
    'node --test & sleep 1',
    'node --test $(ls test)',
    'node --test `ls`',
    'FOO=$BAR node --test',
    'node --test "$HOME/x"',
    'node --test # comment',
    'cross-env-shell "node --test"',
    'node --test "unclosed',
    'TZ=UTC',
    '',
  ];
  for (const script of bad) {
    assert.throws(() => parseScript(script), /without a shell/, script);
  }
});

test('nodeTestCommand: tzfuzz flags first, then the script minus flags that would break a run', () => {
  const { args, env } = nodeTestCommand(
    'TZ=UTC node --watch --test --test-reporter spec --test-reporter-destination=stdout ' +
      '--experimental-test-coverage --test-update-snapshots --watch-path src --test-shard=1/2 --test-shard 2/2 ' +
      '--import tsx "test/*.js"',
    '/tmp/results.json',
  );
  assert.match(args[0], /^--test-reporter=file:\/\/.*\/dist\/adapters\/node-test-reporter\.js$/);
  assert.equal(args[1], '--test-reporter-destination=/tmp/results.json');
  assert.deepEqual(args.slice(2), ['--test', '--import', 'tsx', 'test/*.js']);
  assert.deepEqual(env, { TZ: 'UTC' });
  for (const script of ['vitest run', 'node script.js', 'tsx --test']) {
    assert.throws(() => nodeTestCommand(script, '/tmp/r.json'), /isn't "node … --test …"/, script);
  }
});

test('nodeTestAdapter.detect', () => {
  assert.equal(nodeTestAdapter.detect(fixture('node-basic')), true);
  assert.equal(nodeTestAdapter.detect(ROOT), true); // tzfuzz itself: node --test "test/*.test.js"
  assert.equal(nodeTestAdapter.detect(fixture('')), false); // no package.json
});

// runScenario on a real project.

test('runScenario: the Dandy check passes at UTC 00:30 and fails at Tokyo 00:30', async () => {
  const dir = fixture('node-basic');
  const utc = await runScenario(dir, nodeTestAdapter, UTC_EARLY);
  const tokyo = await runScenario(dir, nodeTestAdapter, TOKYO_EARLY);
  const want = {
    'test/dates.test.js > always passes': 'passed',
    'test/dates.test.js > labs holidays today in UTC is today locally': 'passed',
    'test/dates.test.js > skipped one': 'skipped',
    'test/dates.test.js > todo one': 'skipped',
    'test/dates.test.js > cleanup tidies up': 'passed',
    'test/dates.test.js > cleanup (hook)': 'failed', // an after hook in a suite
    'test/top-hook.test.js > passes anyway': 'passed',
    'test/top-hook.test.js > (file hook)': 'failed', // an after hook at file level
  };
  for (const [run, dandy] of [[utc, 'passed'], [tokyo, 'failed']]) {
    assert.equal(run.status, 'ok', run.error);
    const got = Object.fromEntries(run.tests.map((t) => [t.id, t.status]));
    assert.deepEqual(got, { ...want, 'test/dates.test.js > labs holidays today in UTC is today locally': dandy });
  }
  // This project leaves TZ alone, so neither run reports a zone override.
  for (const run of [utc, tokyo]) {
    assert.equal(run.zoneOverride, null);
    assert.deepEqual(run.warnings, []);
  }
  const failure = byId(tokyo)['test/dates.test.js > labs holidays today in UTC is today locally'];
  assert.match(failure.message, /strictly equal/);
  assert.match(byId(utc)['test/dates.test.js > cleanup (hook)'].message, /teardown broke/);
});

test('runScenario: the baseline runs with no fake clock', async () => {
  const run = await runScenario(fixture('node-basic'), nodeTestAdapter, null);
  assert.equal(run.status, 'ok', run.error);
  assert.equal(run.scenario, null);
  assert.equal(byId(run)['test/dates.test.js > always passes'].status, 'passed');
  assert.equal(run.tests.length, 8);
});

test('runScenario: a file that fails to load is one failed result named (file)', async () => {
  const run = await runScenario(fixture('node-load-error'), nodeTestAdapter, UTC_EARLY);
  assert.equal(run.status, 'ok', run.error);
  assert.deepEqual(run.tests.map((t) => [t.id, t.status]), [['test/throws.test.js > (file)', 'failed']]);
});

test('runScenario: runs without usable results are errors, never passes', async () => {
  const dir = fixture('node-basic');
  const adapter = (command) => ({ ...nodeTestAdapter, command });
  const noResults = await runScenario(dir, adapter(() => ({ args: ['-e', ''], env: {} })), UTC_EARLY);
  assert.equal(noResults.status, 'error');
  assert.match(noResults.error, /no usable results/);
  assert.deepEqual(noResults.tests, []);

  const noTests = await runScenario(dir, adapter(({ resultsFile }) => nodeTestCommand('node --test "nothing/*.test.js"', resultsFile)), UTC_EARLY);
  assert.equal(noTests.status, 'error');
  assert.match(noTests.error, /no tests ran/);

  const hangs = await runScenario(dir, adapter(() => ({ args: ['-e', 'setTimeout(() => {}, 60_000)'], env: {} })), UTC_EARLY, { timeoutMs: 300 });
  assert.equal(hangs.status, 'error');
  assert.match(hangs.error, /timed out after 300 ms/);
});

test('runScenario: a test script tzfuzz cannot run throws instead of failing every run', async () => {
  const broken = { ...nodeTestAdapter, command: () => nodeTestCommand('npm run build && node --test', '/tmp/r.json') };
  await assert.rejects(runScenario(fixture('node-basic'), broken, UTC_EARLY), /without a shell/);
});

test('runScenario: test files that change TZ themselves are reported, file by file', async () => {
  // Each file only reads a fixed date, never "now". pins-utc sets TZ=UTC, unset deletes TZ,
  // lowercase sets "asia/tokyo" (not resolved by Node, so a pin), alias sets ":Asia/Tokyo" (the
  // scenario's own zone, so not a pin), clean leaves TZ alone.
  const run = await runScenario(fixture('node-zone-pin'), nodeTestAdapter, TOKYO_EARLY);
  assert.equal(run.status, 'ok', run.error);
  assert.deepEqual(run.zoneOverride, { scope: 'files', files: ['test/lowercase.test.js', 'test/pins-utc.test.js', 'test/unset.test.js'] });
  assert.deepEqual([...run.warnings].sort(), [
    'test/lowercase.test.js sets TZ to "asia/tokyo" during the run, so tests ran in "asia/tokyo" instead of "Asia/Tokyo"',
    'test/pins-utc.test.js sets TZ to "UTC" during the run, so tests ran in "UTC" instead of "Asia/Tokyo"',
    "test/unset.test.js deletes TZ during the run, so tests ran in this machine's zone instead of \"Asia/Tokyo\"",
  ]);
  // The baseline has no scenario zone, so nothing is checked.
  const baseline = await runScenario(fixture('node-zone-pin'), nodeTestAdapter, null);
  assert.equal(baseline.zoneOverride, null);
  assert.deepEqual(baseline.warnings, []);
});
