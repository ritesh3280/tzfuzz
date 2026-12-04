import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { namePattern } from '../dist/adapters/types.js';
import { scenarioEnv, runScenario, controlInstant } from '../dist/runner.js';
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
  assert.deepEqual(run.tests.map((t) => [t.id, t.status, t.kind]), [['test/throws.test.js > (file)', 'failed', 'file']]);
  // Node's own message is just "test failed": the real error comes from the file's stderr.
  assert.match(run.tests[0].message, /Error: broken at import/);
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

test('runScenario: a run killed by a signal names the signal, and says out of memory only for SIGKILL', async () => {
  const dir = fixture('node-basic');
  const killedBy = (signal, target = UTC_EARLY) => runScenario(dir, { ...nodeTestAdapter, command: () => ({ args: ['-e', `process.kill(process.pid, '${signal}')`], env: {} }) }, target);
  const killed = await killedBy('SIGKILL');
  assert.equal(killed.status, 'error');
  assert.equal(killed.exitCode, null);
  assert.match(killed.error, /^no usable results \(killed by SIGKILL, likely out of memory; try --concurrency 1\): /);
  const suiteKilled = /^no usable results \(the suite itself was killed by SIGKILL, likely out of memory; give it more memory\): /;
  assert.match((await killedBy('SIGKILL', null)).error, suiteKilled);
  assert.match((await killedBy('SIGKILL', { clockOnly: true, instant: Date.UTC(2026, 5, 15, 12), tick: true })).error, suiteKilled);
  const terminated = await killedBy('SIGTERM');
  assert.match(terminated.error, /^no usable results \(killed by SIGTERM\): /);
  const exited = await runScenario(dir, { ...nodeTestAdapter, command: () => ({ args: ['-e', 'process.exit(3)'], env: {} }) }, UTC_EARLY);
  assert.match(exited.error, /^no usable results \(exit code 3\): /);
});

test('runScenario: Playwright failing to launch a browser is reported as unsupported browser mode', async () => {
  const dir = fixture('node-basic');
  const text = "browserType.launch: Executable doesn't exist at /cache/chromium\\nLooks like Playwright was just installed";
  const run = await runScenario(dir, { ...nodeTestAdapter, command: () => ({ args: ['-e', `console.error("${text}")`], env: {} }) }, UTC_EARLY);
  assert.equal(run.status, 'error');
  assert.match(run.error, /^Vitest browser mode is not supported: /);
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

// Re-running single results (`only`), and timeouts.

test('namePattern: escaped, anchored, and matching both of Vitest’s separators', () => {
  const pattern = new RegExp(namePattern({ suites: ['labs (2026) [eu]'], title: 'parses *exactly*? $5 + tax.' }));
  assert.ok(pattern.test('labs (2026) [eu] parses *exactly*? $5 + tax.')); // " ": node:test, Vitest 3 and 4
  assert.ok(pattern.test('labs (2026) [eu] > parses *exactly*? $5 + tax.')); // " > ": Vitest 5
  for (const other of ['labs (2026) [eu] parses *exactly*? $5 + tax. 2', 'my labs (2026) [eu] parses *exactly*? $5 + tax.', 'labs 2026 eu parses exactly 5 tax']) {
    assert.ok(!pattern.test(other), other);
  }
});

test('nodeTestCommand with only: a name filter among tzfuzz’s flags, replacing the script’s own', () => {
  const target = { kind: 'test', suites: ['labs'], title: 'open' };
  const { args } = nodeTestCommand('node --test --test-name-pattern=keep "test/*.js"', '/r.json', target);
  assert.deepEqual(args.slice(2), [`--test-name-pattern=${namePattern(target)}`, '--test', 'test/*.js']);
  // A hook result has no name to filter on: the whole suite runs.
  const hook = nodeTestCommand('node --test "test/*.js"', '/r.json', { kind: 'hook', suites: ['labs'], title: '(hook)' });
  assert.deepEqual(hook.args.slice(2), ['--test', 'test/*.js']);
  // A normal run keeps the script's own name filter.
  assert.ok(nodeTestCommand('node --test --test-name-pattern=keep "test/*.js"', '/r.json').args.includes('--test-name-pattern=keep'));
});

test('runScenario with only: each node:test result re-runs on its own', async () => {
  const dir = fixture('node-only');
  const full = await runScenario(dir, nodeTestAdapter, UTC_EARLY);
  assert.equal(full.status, 'ok', full.error);
  assert.deepEqual(full.tests.map((t) => t.id).sort(), [
    'test/a.test.js > labs (2026) [eu] parses 2026-03-10 at 00:00 *exactly*? $5 + tax.',
    'test/a.test.js > same name',
    'test/a.test.js > same name #2',
    'test/b.test.js > same name',
  ]);
  for (const target of full.tests) {
    const one = await runScenario(dir, nodeTestAdapter, UTC_EARLY, { only: target });
    assert.equal(one.status, 'ok', `${target.id}: ${one.error}`);
    assert.deepEqual(one.tests.map((t) => [t.id, t.status]), [[target.id, target.status]]);
  }
  const renamed = { ...full.tests[0], id: 'test/a.test.js > renamed', title: 'renamed', suites: [], name: 'renamed' };
  const gone = await runScenario(dir, nodeTestAdapter, UTC_EARLY, { only: renamed });
  assert.equal(gone.status, 'error');
  assert.match(gone.error, /test not found in the re-run: test\/a\.test\.js > renamed/);
});

test('runScenario with only: a hook result re-runs the whole suite and is picked out', async () => {
  const dir = fixture('node-basic');
  const full = await runScenario(dir, nodeTestAdapter, UTC_EARLY);
  const dandy = full.tests.find((t) => t.title === 'today in UTC is today locally');
  assert.deepEqual([dandy.suites, dandy.kind], [['labs', 'holidays'], 'test']);
  for (const id of ['test/dates.test.js > cleanup (hook)', 'test/top-hook.test.js > (file hook)']) {
    const one = await runScenario(dir, nodeTestAdapter, UTC_EARLY, { only: full.tests.find((t) => t.id === id) });
    assert.deepEqual(one.tests.map((t) => [t.id, t.status, t.kind]), [[id, 'failed', 'hook']]);
  }
});

test('runScenario: a timeout kills the whole process tree, not just the runner', async () => {
  // The hanging test writes its own process id. node:test runs it in a child of the runner, which
  // used to survive the runner being killed.
  const pidFile = path.join(mkdtempSync(path.join(tmpdir(), 'tzfuzz-hang-')), 'pid');
  process.env.HANG_PID_FILE = pidFile;
  let pid;
  try {
    const run = await runScenario(fixture('node-hang'), nodeTestAdapter, UTC_EARLY, { timeoutMs: 2000 });
    assert.equal(run.status, 'error');
    assert.match(run.error, /timed out after 2000 ms/);
    pid = Number(readFileSync(pidFile, 'utf8'));
    await sleep(300);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `test process ${pid} is still running`);
  } finally {
    delete process.env.HANG_PID_FILE;
    try {
      process.kill(pid, 'SIGKILL'); // never leave it behind, even when the check fails
    } catch {}
  }
});

test('the node:test reporter records a file-level result only when the file failed', async () => {
  // With a name filter, Node reports each file where nothing matched as a passing test named
  // after the file. That means nothing, so the raw results must not contain it.
  const dir = fixture('node-only');
  // Only a.test.js has this test, so b.test.js is a file where nothing matched.
  const target = { kind: 'test', suites: ['labs (2026) [eu]'], title: 'parses 2026-03-10 at 00:00 *exactly*? $5 + tax.' };
  const resultsFile = path.join(mkdtempSync(path.join(tmpdir(), 'tzfuzz-raw-')), 'results.json');
  const { args } = nodeTestCommand('node --test "test/*.test.js"', resultsFile, target);
  const { spawnSync } = await import('node:child_process');
  spawnSync(process.execPath, args, { cwd: dir, env: scenarioEnv(null, process.env) });
  const raw = nodeTestAdapter.parse(resultsFile);
  assert.ok(raw.length > 0);
  assert.deepEqual(raw.filter((r) => r.kind === 'file'), []);
  assert.deepEqual(raw.map((r) => r.title), [target.title]);
});

test('scenarioEnv: a clock-only run has the fake clock but keeps the baseline’s zone', () => {
  const clockOnly = { clockOnly: true, instant: 1_700_000_000_000, tick: true };
  const env = scenarioEnv(clockOnly, { TZ: 'Europe/Paris' }, {}, '/tmp/zone-report.jsonl');
  assert.equal(env.TZ, 'Europe/Paris');
  assert.equal(env.TZFUZZ_NOW, '1700000000000');
  assert.equal(env.TZFUZZ_TICK, '1');
  assert.equal(env.NODE_OPTIONS, `--import ${REGISTER}`);
  // No scenario zone, so nothing to check against.
  assert.equal(env.TZFUZZ_ZONE, undefined);
  assert.equal(env.TZFUZZ_REPORT, undefined);
  // A TZ set by the test script itself is kept too, exactly as in the baseline.
  assert.equal(scenarioEnv(clockOnly, { TZ: 'Europe/Paris' }, { TZ: 'UTC' }).TZ, 'UTC');
  assert.equal(scenarioEnv(clockOnly, {}).TZ, undefined);
});

test('controlInstant: halfway between local noon and UTC noon on June 15, in the TZ the script or the user sets', () => {
  const adapterWith = (env) => ({ name: 'fake', detect: () => true, command: () => ({ args: [], env }), parse: () => [] });
  const dir = process.cwd();
  const at = (env) => new Date(controlInstant(dir, adapterWith(env), 2026)).toISOString();
  // Including TZ values Intl can't name but Date still uses.
  for (const [tz, utc] of [
    ['Asia/Tokyo', '2026-06-15T07:30:00.000Z'], // 16:30 local
    [':Europe/Paris', '2026-06-15T11:00:00.000Z'],
    ['asia/tokyo', '2026-06-15T07:30:00.000Z'],
    ['Pacific/Pago_Pago', '2026-06-15T17:30:00.000Z'], // 06:30 local
    ['Pacific/Kiritimati', '2026-06-15T05:00:00.000Z'], // 19:00 local: local noon would be June 14 in UTC
    ['Pacific/Chatham', '2026-06-15T05:37:30.000Z'], // +12:45
  ]) {
    if (tz === 'asia/tokyo' && process.platform !== 'darwin') continue; // only macOS resolves it case-insensitively
    assert.equal(at({ TZ: tz }), utc, tz);
  }
  // In every zone, the local date and the UTC date agree, and both clocks are 5+ hours from midnight.
  for (const zone of Intl.supportedValuesOf('timeZone').filter((z, i) => i % 15 === 0).concat(['Pacific/Kiritimati', 'Etc/GMT+12', 'Etc/GMT-14'])) {
    const instant = controlInstant(dir, adapterWith({ TZ: zone }), 2026);
    const local = new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(instant);
    const part = (type) => local.find((p) => p.type === type).value;
    const utc = new Date(instant);
    assert.equal(`${part('year')}-${part('month')}-${part('day')}`, utc.toISOString().slice(0, 10), zone);
    for (const minutes of [Number(part('hour')) * 60 + Number(part('minute')), utc.getUTCHours() * 60 + utc.getUTCMinutes()]) {
      assert.ok(minutes >= 5 * 60 && minutes <= 19 * 60, `${zone}: ${minutes} minutes after midnight`);
    }
  }
  // No TZ in the script: the user's own.
  const originalTZ = process.env.TZ;
  process.env.TZ = 'America/St_Johns'; // -2:30 in June
  try {
    assert.equal(at({}), '2026-06-15T13:15:00.000Z');
    // The script's TZ wins over the user's.
    assert.equal(at({ TZ: 'UTC' }), '2026-06-15T12:00:00.000Z');
  } finally {
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
  }
  assert.throws(() => controlInstant(dir, adapterWith({}), 2026.5), RangeError);
});

test('runScenario: a project reached through a symlink gets the same ids and zone overrides as through its real path', async () => {
  const { mkdtempSync, symlinkSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { vitestAdapter } = await import('../dist/adapters/vitest.js');
  const links = mkdtempSync(path.join(tmpdir(), 'tzfuzz-symlink-'));
  try {
    for (const [name, adapter] of [['node-basic', nodeTestAdapter], ['vitest-basic', vitestAdapter], ['node-zone-pin', nodeTestAdapter]]) {
      const link = path.join(links, name);
      symlinkSync(fixture(name), link);
      const [direct, linked] = await Promise.all([runScenario(fixture(name), adapter, TOKYO_EARLY), runScenario(link, adapter, TOKYO_EARLY)]);
      assert.equal(linked.status, 'ok', `${name}: ${linked.error}`);
      assert.deepEqual(linked.tests.map((t) => [t.id, t.status]), direct.tests.map((t) => [t.id, t.status]), name);
      assert.ok(linked.tests.every((t) => t.file.startsWith('test/')), name);
      assert.deepEqual(linked.zoneOverride, direct.zoneOverride, name);
    }
  } finally {
    rmSync(links, { recursive: true, force: true });
  }
});
