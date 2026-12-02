import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectAdapter } from '../dist/adapters/index.js';
import { isPytestProject, pythonFor, pytestAdapter, RESULTS_PLUGIN_DIR } from '../dist/adapters/pytest.js';
import { clockFromEnv } from '../dist/clock/env.js';
import { PYTHON_CLOCK_DIR, runScenario, scenarioEnv } from '../dist/runner.js';
import { buildScenarios } from '../dist/scenarios.js';
import { NO_PYTHON, testPython } from './python-env.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const python = testPython();
const needsPython = { skip: python ? false : NO_PYTHON };
const scenario = (zone, category) => buildScenarios({ zones: [zone], categories: [category], year: 2026 })[0];
const scratch = () => mkdtempSync(path.join(tmpdir(), 'tzfuzz-pytest-'));

function withTZ(zone, work) {
  const original = process.env.TZ;
  process.env.TZ = zone;
  const restore = () => (original === undefined ? delete process.env.TZ : (process.env.TZ = original));
  try {
    const result = work();
    if (result instanceof Promise) return result.finally(restore);
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

function tree(dir) {
  return readdirSync(dir, { recursive: true }).map(String).sort();
}

test('pytest: a folder is a pytest project when it has a pytest configuration', () => {
  const cases = [
    ['pytest.ini', '[pytest]\n', true],
    ['pyproject.toml', '[tool.pytest.ini_options]\naddopts = "-q"\n', true],
    ['pyproject.toml', '[tool.black]\nline-length = 100\n', false],
    ['setup.cfg', '[tool:pytest]\ntestpaths = tests\n', true],
    ['setup.cfg', '[metadata]\nname = x\n', false],
    ['tox.ini', '[pytest]\naddopts = -q\n', true],
    ['tox.ini', '[tox]\nenvlist = py311\n', false],
    ['conftest.py', '', true],
  ];
  for (const [file, text, expected] of cases) {
    const dir = scratch();
    writeFileSync(path.join(dir, file), text);
    assert.equal(isPytestProject(dir), expected, `${file}: ${text}`);
  }
  assert.equal(isPytestProject(scratch()), false);
  assert.equal(detectAdapter(fixture('pytest-basic')).name, 'pytest');
  const both = scratch();
  cpSync(fixture('node-basic'), both, { recursive: true });
  writeFileSync(path.join(both, 'conftest.py'), '');
  assert.throws(() => detectAdapter(both), /fits more than one runner: node:test, pytest\. Choose one with --runner/);
  assert.throws(() => detectAdapter(scratch()), /can't tell how to run the tests.*no package\.json test script.*pytest configuration/s);
});

test('pytest: the interpreter is the one given, then .venv, then venv, then python3', () => {
  const dir = scratch();
  assert.equal(pythonFor(dir), 'python3');
  mkdirSync(path.join(dir, 'venv', 'bin'), { recursive: true });
  writeFileSync(path.join(dir, 'venv', 'bin', 'python'), '');
  assert.equal(pythonFor(dir), path.join(dir, 'venv', 'bin', 'python'));
  mkdirSync(path.join(dir, '.venv', 'bin'), { recursive: true });
  writeFileSync(path.join(dir, '.venv', 'bin', 'python'), '');
  assert.equal(pythonFor(dir), path.join(dir, '.venv', 'bin', 'python'));
  assert.equal(pythonFor(dir, '/opt/py/bin/python3.12'), '/opt/py/bin/python3.12');
  assert.equal(pytestAdapter('/opt/py/bin/python3.12').command({ dir }).program, '/opt/py/bin/python3.12');
});

test('pytest: the command collects results through the plugin, and a re-run names one node id', () => {
  const dir = fixture('pytest-basic');
  const adapter = pytestAdapter('python3');
  const full = adapter.command({ dir, resultsFile: '/tmp/x/results.json' });
  assert.deepEqual(full.args, [
    '-m', 'pytest', '-p', 'no:cacheprovider', '-p', 'no:randomly', '--continue-on-collection-errors', '--maxfail=0',
    '-p', 'tzfuzz_pytest', '--tzfuzz-results=/tmp/x/results.json',
  ]);
  assert.equal(full.env.PYTHONPATH.split(path.delimiter)[0], RESULTS_PLUGIN_DIR);
  assert.equal(full.env.PYTHONDONTWRITEBYTECODE, '1');
  assert.equal(full.env.COVERAGE_FILE, '/tmp/x/.coverage');
  const only = { file: 'tests/test_x.py', suites: ['TestGroup', 'TestNested'], title: 'test_deep[a b/c]', kind: 'test' };
  const rerun = adapter.command({ dir, only });
  assert.equal(rerun.args.at(-1), `${path.join(dir, 'tests/test_x.py')}::TestGroup::TestNested::test_deep[a b/c]`);
  assert.equal(rerun.env.PYTHONPATH, undefined);
  assert.equal(adapter.command({ dir, only: { ...only, kind: 'file' } }).args.includes('--maxfail=0'), true);
  assert.equal(adapter.command({ dir, only: { ...only, kind: 'file' } }).args.at(-1), '--maxfail=0');
});

test('pytest: every outcome maps the way pytest itself reports it', needsPython, async () => {
  const dir = fixture('pytest-kinds');
  const run = await runScenario(dir, pytestAdapter(python), null);
  assert.equal(run.status, 'ok', run.error);
  const summary = spawnSync(python, ['-m', 'pytest', '-v', '-rA', '-p', 'no:cacheprovider', '--continue-on-collection-errors'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  }).stdout;
  const statusOf = { PASSED: 'passed', XPASS: 'passed', FAILED: 'failed', ERROR: 'failed', SKIPPED: 'skipped', XFAIL: 'skipped' };
  const expected = new Map();
  const note = (id, word) => expected.get(id) !== 'failed' && expected.set(id, statusOf[word]);
  for (const line of summary.split('\n')) {
    const perTest = /^(\S+?)::(.+?) (PASSED|XPASS|FAILED|ERROR|SKIPPED|XFAIL)\b/.exec(line);
    if (perTest) note(`${perTest[1]} > ${perTest[2].split('::').join(' ')}`, perTest[3]);
    const collection = /^ERROR (\S+\.py)(?: - .*)?$/.exec(line);
    if (collection) note(`${collection[1]} > (file)`, 'ERROR');
  }
  const actual = new Map(run.tests.map((t) => [t.id, t.status]));
  assert.deepEqual(Object.fromEntries([...actual].sort()), Object.fromEntries([...expected].sort()));
  const byId = Object.fromEntries(run.tests.map((t) => [t.id, t]));
  assert.equal(byId['tests/test_broken_import.py > (file)'].kind, 'file');
  assert.match(byId['tests/test_broken_import.py > (file)'].message, /No module named 'does_not_exist_anywhere'/);
  assert.match(byId['tests/test_kinds.py > test_fixture_error'].message, /^\(setup\) RuntimeError: fixture boom/);
  assert.match(byId['tests/test_kinds.py > test_teardown_error'].message, /^\(teardown\) RuntimeError: teardown boom/);
  assert.deepEqual(byId['tests/test_kinds.py > TestGroup TestNested test_deep'].suites, ['TestGroup', 'TestNested']);
  assert.equal(byId['tests/test_kinds.py > test_param[a b/c]'].title, 'test_param[a b/c]');
});

test('pytest: a re-run of one test runs only that node id', needsPython, async () => {
  const dir = fixture('pytest-kinds');
  const adapter = pytestAdapter(python);
  const all = await runScenario(dir, adapter, null);
  for (const id of ['tests/test_kinds.py > test_param[a b/c]', 'tests/test_kinds.py > TestGroup TestNested test_deep', 'tests/test_kinds.py > test_fixture_error']) {
    const only = all.tests.find((t) => t.id === id);
    const again = await runScenario(dir, adapter, null, { only });
    assert.equal(again.status, 'ok', again.error);
    assert.deepEqual(again.tests.map((t) => [t.id, t.status]), [[id, only.status]]);
  }
});

function pythonNow(env) {
  const code = [
    'import json, time',
    'from datetime import date, datetime, timezone',
    'print(json.dumps({',
    '  "now": datetime.now().isoformat(timespec="milliseconds"),',
    '  "today": date.today().isoformat(),',
    '  "utcnow": datetime.utcnow().isoformat(timespec="milliseconds"),',
    '  "aware": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),',
    '  "ms": time.time_ns() // 1_000_000,',
    '  "time": round(time.time() * 1000),',
    '  "strftime": time.strftime("%Y-%m-%d %H:%M:%S"),',
    '  "localtime": list(time.localtime()[:6]),',
    '  "gmtime": list(time.gmtime()[:6]),',
    '}))',
  ].join('\n');
  const result = spawnSync(python, ['-c', code], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function wall(instant, zone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(instant)
      .map((p) => [p.type, p.value]),
  );
  const ms = String(((instant % 1000) + 1000) % 1000).padStart(3, '0');
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}`, ms, parts };
}

const ZONES = ['UTC', 'Asia/Tokyo', 'America/St_Johns', 'Pacific/Chatham', 'Asia/Kathmandu', 'America/New_York', 'Australia/Lord_Howe', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'];

test('pytest clock: frozen now matches Intl in every scenario of the standard preset for 9 zones', needsPython, () => {
  const scenarios = buildScenarios({ preset: 'standard', zones: ZONES, year: 2026 });
  assert.ok(scenarios.length > 60);
  for (const s of scenarios) {
    const env = { ...scenarioEnv(s, process.env), TZFUZZ_TICK: '0' };
    const got = pythonNow(env);
    const local = wall(s.instant, s.zone);
    const utc = wall(s.instant, 'UTC');
    const numbers = (w) => ['year', 'month', 'day', 'hour', 'minute', 'second'].map((k) => Number(w.parts[k]));
    assert.deepEqual(got, {
      now: `${local.date}T${local.time}.${local.ms}`,
      today: local.date,
      utcnow: `${utc.date}T${utc.time}.${utc.ms}`,
      aware: `${utc.date}T${utc.time}.${utc.ms}+00:00`,
      ms: s.instant,
      time: s.instant,
      strftime: `${local.date} ${local.time}`,
      localtime: numbers(local),
      gmtime: numbers(utc),
    }, s.id);
  }
});

test('pytest clock: agrees with time-machine, which patches the clock in C, at the same instants', needsPython, () => {
  const scenarios = buildScenarios({ preset: 'quick', zones: ZONES, year: 2026 });
  const travel = [
    'import json, sys, time, time_machine',
    'from datetime import date, datetime, timezone',
    'with time_machine.travel(int(sys.argv[1]) / 1000, tick=False):',
    '    print(json.dumps({',
    '      "now": datetime.now().isoformat(timespec="milliseconds"),',
    '      "today": date.today().isoformat(),',
    '      "aware": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),',
    '      "strftime": time.strftime("%Y-%m-%d %H:%M:%S"),',
    '      "localtime": list(time.localtime()[:6]),',
    '    }))',
  ].join('\n');
  for (const s of scenarios) {
    const oracle = spawnSync(python, ['-c', travel, String(s.instant)], { env: { ...process.env, TZ: s.zone }, encoding: 'utf8' });
    assert.equal(oracle.status, 0, oracle.stderr);
    const { now, today, aware, strftime, localtime } = pythonNow({ ...scenarioEnv(s, process.env), TZFUZZ_TICK: '0' });
    assert.deepEqual({ now, today, aware, strftime, localtime }, JSON.parse(oracle.stdout), s.id);
  }
});

test('pytest clock: a ticking clock starts at TZFUZZ_NOW and moves forward', needsPython, () => {
  const start = Date.UTC(2026, 2, 8, 7);
  const code = 'import time; a = time.time_ns(); time.sleep(0.05); b = time.time_ns(); print(a // 1_000_000, b // 1_000_000)';
  const result = spawnSync(python, ['-c', code], { env: { ...process.env, PYTHONPATH: PYTHON_CLOCK_DIR, TZFUZZ_NOW: String(start), TZ: 'UTC' }, encoding: 'utf8' });
  const [a, b] = result.stdout.trim().split(' ').map(Number);
  assert.ok(a >= start && a < start + 2000, `${a}`);
  assert.ok(b - a >= 50 && b - a < 2000, `${b - a}`);
  const frozen = spawnSync(python, ['-c', code], { env: { ...process.env, PYTHONPATH: PYTHON_CLOCK_DIR, TZFUZZ_NOW: String(start), TZFUZZ_TICK: '0', TZ: 'UTC' }, encoding: 'utf8' });
  assert.equal(frozen.stdout.trim(), `${start} ${start}`);
});

test('pytest clock: TZFUZZ_NOW, TZFUZZ_TICK and TZ are read exactly like the Node register reads them', needsPython, () => {
  const values = [
    '0', '-1', '1773000000000', '8640000000000000', '8640000000000001', '-8640000000000001', ' 1773000000000 ',
    '2026-03-08T07:00Z', '2026-03-08T07:00:00Z', '2026-03-08T07:00:00.5Z', '2026-03-08T07:00:00.123456Z',
    '2026-03-08T02:00:00-05:00', '2026-03-08T07:00:00+14:00', '2026-03-08T07:00:00+23:59', '2026-03-08T07:00:00+24:00',
    '2024-02-29T00:00:00Z', '2026-02-29T00:00:00Z', '2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z', '2026-00-10T00:00:00Z',
    '2026-12-31T24:00:00Z', '2026-12-31T24:00:01Z', '2026-12-31T23:60:00Z', '2026-12-31T23:59:60Z',
    '2026-03-08', '2026-03-08T07:00:00', 'abc', '1e3', '+1000', '0001-01-01T00:00:00Z',
  ];
  const code = 'import time; print(time.time_ns() // 1_000_000)';
  for (const value of values) {
    let expected;
    try {
      expected = String(clockFromEnv({ TZFUZZ_NOW: value }).now);
    } catch {
      expected = 'error';
    }
    const result = spawnSync(python, ['-c', code], { env: { ...process.env, PYTHONPATH: PYTHON_CLOCK_DIR, TZFUZZ_NOW: value, TZFUZZ_TICK: '0', TZ: 'UTC' }, encoding: 'utf8' });
    const actual = result.status === 0 ? result.stdout.trim() : 'error';
    assert.equal(actual, expected, value);
    if (actual === 'error') assert.match(result.stderr, /^tzfuzz: TZFUZZ_NOW/, value);
  }
  for (const [env, message] of [
    [{ TZFUZZ_TICK: '2' }, /^tzfuzz: TZFUZZ_TICK must be 0 \(frozen\) or 1 \(ticking\), got "2"/],
    [{ TZ: 'Asia/Tokio' }, /^tzfuzz: TZ="Asia\/Tokio" is not a time zone this system knows/],
  ]) {
    assert.throws(() => clockFromEnv({ TZFUZZ_NOW: '0', TZ: 'UTC', ...env }));
    const result = spawnSync(python, ['-c', 'print("tests ran")'], { env: { ...process.env, PYTHONPATH: PYTHON_CLOCK_DIR, TZFUZZ_NOW: '0', TZ: 'UTC', ...env }, encoding: 'utf8' });
    assert.deepEqual([result.status, result.stdout], [1, '']);
    assert.match(result.stderr, message);
  }
  const unset = spawnSync(python, ['-c', 'import time; print(time.time() > 1.7e9)'], { env: { ...process.env, PYTHONPATH: PYTHON_CLOCK_DIR, TZFUZZ_NOW: '' }, encoding: 'utf8' });
  assert.equal(unset.stdout.trim(), 'True');
});

test('pytest clock: datetime objects still behave like the real ones', needsPython, () => {
  const code = [
    'import copy, pickle, datetime as dt',
    'from datetime import date, datetime, timedelta',
    'now = datetime.now()',
    'real = datetime.__mro__[1](2026, 1, 1)',
    'print(repr(datetime(2026, 1, 2, 3, 4)), repr(date(2026, 1, 2)), repr(datetime), isinstance(real, datetime), issubclass(type(real), datetime),',
    '      isinstance(now, date), isinstance(now + timedelta(hours=1), datetime), pickle.loads(pickle.dumps(now)) == now, copy.deepcopy(now) == now, sep="|")',
  ].join('\n');
  const result = spawnSync(python, ['-c', code], { env: { ...scenarioEnv(scenario('Asia/Tokyo', 'noon'), process.env) }, encoding: 'utf8' });
  assert.equal(result.stdout.trim(), "datetime.datetime(2026, 1, 2, 3, 4)|datetime.date(2026, 1, 2)|<class 'datetime.datetime'>|True|True|True|True|True|True");
});

test("pytest clock: a project's own sitecustomize still runs, with the clock in place", needsPython, () => {
  const own = scratch();
  writeFileSync(path.join(own, 'sitecustomize.py'), 'import builtins, datetime\nbuiltins.OWN_SITE_NOW = datetime.datetime.now().isoformat()\n');
  const s = scenario('Asia/Tokyo', 'noon');
  const env = { ...scenarioEnv(s, { ...process.env, PYTHONPATH: own }), TZFUZZ_TICK: '0' };
  const result = spawnSync(python, ['-c', 'import builtins; print(builtins.OWN_SITE_NOW)'], { env, encoding: 'utf8' });
  assert.equal(result.stdout.trim(), `${wall(s.instant, 'Asia/Tokyo').date}T12:00:00`);
});

test('pytest: a project that changes TZ with time.tzset is a run-wide zone override, and nothing is written into it', needsPython, async () => {
  const pin = fixture('pytest-zone-pin');
  const before = [tree(pin), tree(fixture('pytest-basic'))];
  const adapter = pytestAdapter(python);
  const tokyo = await runScenario(pin, adapter, scenario('Asia/Tokyo', 'noon'));
  assert.equal(tokyo.status, 'ok', tokyo.error);
  assert.deepEqual(tokyo.zoneOverride, { scope: 'run' });
  assert.deepEqual(tokyo.warnings, ['the project sets TZ to "UTC" during the run, so tests ran in "UTC" instead of "Asia/Tokyo"']);
  const utc = await runScenario(pin, adapter, scenario('UTC', 'noon'));
  assert.equal(utc.zoneOverride, null);
  const clean = await runScenario(fixture('pytest-basic'), adapter, scenario('Asia/Tokyo', 'noon'));
  assert.equal(clean.zoneOverride, null);
  assert.deepEqual([tree(pin), tree(fixture('pytest-basic'))], before);
});

test('pytest end to end: the CLI finds the three planted bugs, with windows and repros that hold', needsPython, () => {
  const dir = scratch();
  cpSync(fixture('pytest-basic'), dir, { recursive: true });
  const zones = ['America/Los_Angeles', 'Asia/Tokyo', 'America/New_York'];
  const run = withTZ('UTC', () =>
    spawnSync(process.execPath, [CLI, dir, '--python', python, '--zones', zones.join(','), '--year', '2026', '--concurrency', '3'], {
      encoding: 'utf8',
      env: { ...process.env, TZ: 'UTC' },
      timeout: 600_000,
    }),
  );
  assert.equal(run.status, 1, run.stderr);
  const report = JSON.parse(readFileSync(path.join(dir, '.tzfuzz', 'report.json'), 'utf8'));
  const failures = Object.fromEntries(report.sweep.failuresByTestId.map((f) => [f.test.title, f]));
  assert.deepEqual(Object.keys(failures).sort(), ['test_closed_on_a_holiday', 'test_due_day_reads_the_day_from_a_date', 'test_tomorrow_is_the_same_time_tomorrow']);
  assert.deepEqual(
    report.sweep.baseline.excluded.map((e) => [e.test.title, e.reason]),
    [['test_the_clock_moves_while_waiting', 'fails with a frozen clock, so left out of frozen scenarios']],
  );
  const shrunk = Object.fromEntries(report.shrunk.map((s) => [s.test.title, s]));
  for (const s of Object.values(shrunk)) assert.equal(s.outcome, 'shrunk', s.reason);

  const due = shrunk.test_due_day_reads_the_day_from_a_date;
  assert.equal(due.window.kind, 'zone-only');
  const behindUtc = (zone) => new Date(Date.UTC(2026, 2, 10)).toLocaleDateString('en-CA', { timeZone: zone }) !== '2026-03-10';
  const failed = due.zones.zones.filter((z) => z.status === 'failed').map((z) => z.zone).sort();
  assert.deepEqual(failed, due.zones.zones.map((z) => z.zone).filter(behindUtc).sort());

  const holiday = shrunk.test_closed_on_a_holiday;
  assert.equal(holiday.window.kind, 'time-dependent');
  const { firstFailingInstant: start, firstPassingInstantAfter: end, zone } = holiday.window;
  for (const minute of [start, end - 60_000]) {
    const local = new Date(minute).toLocaleDateString('en-CA', { timeZone: zone });
    assert.notEqual(local, new Date(minute).toISOString().slice(0, 10), new Date(minute).toISOString());
  }
  for (const minute of [start - 60_000, end]) {
    const local = new Date(minute).toLocaleDateString('en-CA', { timeZone: zone });
    assert.equal(local, new Date(minute).toISOString().slice(0, 10), new Date(minute).toISOString());
  }

  const dst = shrunk.test_tomorrow_is_the_same_time_tomorrow;
  assert.equal(dst.window.kind, 'time-dependent');
  const offset = (instant) => new Date(instant).toLocaleString('en-US', { timeZone: dst.window.zone, timeZoneName: 'longOffset' }).split('GMT')[1];
  const change = dst.window.firstPassingInstantAfter;
  assert.notEqual(offset(change - 1), offset(change));
  assert.equal(change - dst.window.firstFailingInstant, 24 * 3_600_000);

  const repro = spawnSync('sh', ['-c', due.repro], { encoding: 'utf8', timeout: 120_000 });
  assert.notEqual(repro.status, 0);
  assert.match(repro.stdout, /assert 9 == 10|FAILED/);
  const inUtc = spawnSync('sh', ['-c', due.repro.replace(/ TZ=\S+ /, ' TZ=UTC ')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(inUtc.status, 0, inUtc.stdout);
  assert.match(due.repro, new RegExp(`^cd \\S+ && PYTHONDONTWRITEBYTECODE=1 CI=1 TZ=America/Los_Angeles TZFUZZ_NOW=\\S+ PYTHONPATH=${PYTHON_CLOCK_DIR} (\\S+) -m pytest `));
  assert.equal(path.resolve(realpathSync(dir), / PYTHONPATH=\S+ (\S+) -m pytest /.exec(due.repro)[1]), python);
  assert.ok(due.repro.endsWith('tests/test_schedule.py::test_due_day_reads_the_day_from_a_date'), due.repro);
});

test('pytest: scenarios put the Python clock first on PYTHONPATH, and the baseline strips one a parent run left', () => {
  const s = scenario('Asia/Tokyo', 'noon');
  const own = ['', '/srv/app/src'].join(path.delimiter);
  assert.equal(scenarioEnv(s, { PYTHONPATH: own }).PYTHONPATH, [PYTHON_CLOCK_DIR, '', '/srv/app/src'].join(path.delimiter));
  assert.equal(scenarioEnv(s, {}).PYTHONPATH, PYTHON_CLOCK_DIR);
  const inherited = ['/old/place/python/clock', '/srv/app/src'].join(path.delimiter);
  assert.equal(scenarioEnv(null, { PYTHONPATH: inherited }).PYTHONPATH, '/srv/app/src');
  assert.equal(scenarioEnv(s, { PYTHONPATH: inherited }).PYTHONPATH, [PYTHON_CLOCK_DIR, '/srv/app/src'].join(path.delimiter));
  assert.equal(scenarioEnv(null, { PYTHONPATH: '/old/place/python/clock' }).PYTHONPATH, undefined);
  assert.equal(scenarioEnv(null, {}).PYTHONPATH, undefined);
});

test('pytest: a project that sets TZ to an alias of the scenario zone is not an override', needsPython, async () => {
  const [etcUtc] = buildScenarios({ zones: ['Etc/UTC'], categories: ['noon'], year: 2026 });
  const run = await runScenario(fixture('pytest-zone-pin'), pytestAdapter(python), etcUtc);
  assert.equal(run.status, 'ok', run.error);
  assert.equal(run.zoneOverride, null);
});

test("pytest: pytest-rerunfailures retries from the project's addopts are turned off", needsPython, async () => {
  const dir = fixture('pytest-reruns');
  process.env.RERUN_STATE_DIR = scratch();
  const run = await runScenario(dir, pytestAdapter(python), null);
  assert.equal(run.status, 'ok', run.error);
  assert.deepEqual(run.tests.map((t) => [t.title, t.status]), [['test_fails_on_the_first_attempt_only', 'failed']]);
  process.env.RERUN_STATE_DIR = scratch();
  const plain = spawnSync(python, ['-m', 'pytest', '-p', 'no:cacheprovider', '-q'], { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  delete process.env.RERUN_STATE_DIR;
  assert.equal(plain.status, 0, plain.stdout);
  assert.match(plain.stdout, /1 passed, 1 rerun/);
});
