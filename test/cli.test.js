import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { registerSpecifier, reproCommand } from '../dist/shrink.js';
import { REGISTER_URL } from '../dist/runner.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = path.join(ROOT, 'dist/cli.js');
const fixture = (name) => path.join(ROOT, 'test/fixtures', name);

function copyOf(name) {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'tzfuzz-cli-')), name);
  cpSync(fixture(name), dir, { recursive: true });
  return dir;
}

const cli = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 300_000, env: { ...process.env, TZ: 'UTC', ...env } });
const sh = (command) => spawnSync('sh', ['-c', command], { encoding: 'utf8', timeout: 120_000, env: { PATH: process.env.PATH, HOME: process.env.HOME } });

test('cli: a confirmed new failure exits 1, writes both reports, and the repro in report.md fails in a real shell', () => {
  const dir = copyOf('node-basic');
  const result = cli([dir, '--zones', 'Asia/Tokyo,UTC', '--preset', 'quick', '--year', '2026']);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^tzfuzz: 4 tests compared across \d+ scenarios in [\d.]+ s: 1 new failure\n/);
  assert.match(result.stdout, /✖ test\/dates\.test\.js > labs holidays today in UTC is today locally\n {4}fails 2026-06-15 00:00–09:00 local in Asia\/Tokyo/);
  const markdown = readFileSync(path.join(dir, '.tzfuzz/report.md'), 'utf8');
  const json = JSON.parse(readFileSync(path.join(dir, '.tzfuzz/report.json'), 'utf8'));
  assert.equal(json.schema, 1);
  assert.equal(json.options.runner, 'node:test');
  assert.equal(json.shrunk[0].outcome, 'shrunk');
  const repro = /```sh\n(.+)\n```/.exec(markdown)[1];
  assert.equal(repro, json.shrunk[0].repro);
  const inTokyo = sh(repro);
  const tokyoOutput = inTokyo.stdout + inTokyo.stderr;
  assert.match(tokyoOutput, /✖ today in UTC is today locally/);
  assert.match(tokyoOutput, /2026-06-15/);
  const inUtc = sh(repro.replace(' TZ=Asia/Tokyo ', ' TZ=UTC '));
  const utcOutput = inUtc.stdout + inUtc.stderr;
  assert.match(utcOutput, /✔ today in UTC is today locally/);
  assert.doesNotMatch(utcOutput, /✖ today in UTC is today locally/);
  assert.doesNotMatch(result.stderr, /\r/);
  assert.ok(result.stderr.split('\n').length < 40, `${result.stderr.split('\n').length} progress lines`);
});

test('cli: no new failures exits 0, and --no-shrink writes reports without repros or shrink runs', () => {
  const dir = copyOf('node-basic');
  const clean = cli([dir, '--zones', 'UTC', '--preset', 'quick', '--year', '2026']);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /: 0 new failures\n/);
  const unshrunk = cli([dir, '--zones', 'Asia/Tokyo,UTC', '--preset', 'quick', '--year', '2026', '--no-shrink']);
  assert.equal(unshrunk.status, 1, unshrunk.stderr);
  assert.doesNotMatch(unshrunk.stderr, /shrinking/);
  const json = JSON.parse(readFileSync(path.join(dir, '.tzfuzz/report.json'), 'utf8'));
  assert.deepEqual(json.shrunk, []);
  assert.equal(json.options.shrink, false);
  assert.doesNotMatch(readFileSync(path.join(dir, '.tzfuzz/report.md'), 'utf8'), /```sh/);
  assert.match(unshrunk.stdout, / {4}fails in \d+ scenarios?: Asia\/Tokyo@/);
});

test('cli: usage errors and setup problems exit 2 with a message', () => {
  for (const [args, message] of [
    [['--preset', 'huge'], /--preset must be quick, standard or deep, got huge/],
    [['--concurrency', '0'], /--concurrency must be a whole number of at least 1, got 0/],
    [['--year', '26'], /--year must be a four-digit year, got 26/],
    [['--runner', 'jest'], /--runner must be node or vitest, got jest/],
    [['a', 'b'], /expected one project folder, got 2: a b/],
    [['--bogus'], /Unknown option '--bogus'/],
    [['/no/such/folder'], /not a folder: \/no\/such\/folder/],
    [['--zones', ','], /--zones needs at least one zone/],
    [[fixture('node-basic'), '--zones', 'Not/AZone'], /unknown time zone "Not\/AZone"/],
    [[fixture('node-basic'), '--runner', 'vitest'], /the test script isn't "vitest …"/],
  ]) {
    const result = cli(args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
  }
  assert.deepEqual([cli(['--help']).status, cli(['--help']).stdout.startsWith('usage: tzfuzz [dir]')], [0, true]);
});

test('cli: a baseline that can’t run exits 2 with the build-first hint', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tzfuzz-cli-nobuild-'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test "dist/*.test.js"' } }));
  const result = cli([dir, '--zones', 'UTC', '--preset', 'quick']);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /didn't run normally/);
  assert.match(result.stderr, /npm steps like "pretest" don't run; build first/);
  assert.equal(existsSync(path.join(dir, '.tzfuzz')), false);
});

test('cli: a project whose only test file fails to load exits 2 instead of reporting 0 new failures', () => {
  const dir = copyOf('node-load-error');
  const result = cli([dir, '--zones', 'UTC', '--preset', 'quick', '--year', '2026']);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /no tests could be compared, so nothing was checked \(1 excluded: test\/throws\.test\.js > \(file\), failed\)/);
  assert.equal(result.stdout, '');
  assert.equal(existsSync(path.join(dir, '.tzfuzz')), false);
});

test('cli: a baseline killed by a signal names it and does not suggest a build step', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tzfuzz-cli-killed-'));
  mkdirSync(path.join(dir, 'test'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test --test-isolation=none "test/*.test.js"' } }));
  writeFileSync(path.join(dir, 'test/kill.test.js'), "process.kill(process.pid, 'SIGKILL');\n");
  const result = cli([dir, '--zones', 'UTC', '--preset', 'quick']);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /didn't run normally .*the suite itself was killed by SIGKILL, likely out of memory; give it more memory/);
  assert.doesNotMatch(result.stderr, /--concurrency/);
  assert.doesNotMatch(result.stderr, /exit code null/);
  assert.doesNotMatch(result.stderr, /pretest/);
});

test('cli: a run that fails launching Playwright says browser mode is not supported, with no build step hint', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tzfuzz-cli-browser-'));
  mkdirSync(path.join(dir, 'test'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test --test-isolation=none "test/*.test.js"' } }));
  writeFileSync(path.join(dir, 'test/launch.test.js'), "console.error(\"browserType.launch: Executable doesn't exist at /cache/chromium\\nLooks like Playwright was just installed\");\nprocess.exit(1);\n");
  const result = cli([dir, '--zones', 'UTC', '--preset', 'quick']);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /didn't run normally .*Vitest browser mode is not supported/);
  assert.doesNotMatch(result.stderr, /pretest/);
});

test('cli: a zone where every run crashes is reported and exits 1, though no test failed', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tzfuzz-cli-zonecrash-'));
  mkdirSync(path.join(dir, 'test'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test --test-isolation=none "test/*.test.js"' } }));
  writeFileSync(path.join(dir, 'test/loop.test.js'), "import { test } from 'node:test';\nif (process.env.TZ === 'Asia/Tokyo') process.kill(process.pid, 'SIGKILL');\ntest('fine', () => {});\n");
  const result = cli([dir, '--zones', 'UTC,Asia/Tokyo', '--preset', 'quick', '--year', '2026']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /: 0 new failures\n/);
  assert.match(result.stdout, /\n {2}✖ every run in Asia\/Tokyo crashed or timed out \((\d+) of \1\); the baseline passes\n/);
  assert.doesNotMatch(result.stdout, /every run in UTC/);
  const json = JSON.parse(readFileSync(path.join(dir, '.tzfuzz/report.json'), 'utf8'));
  assert.equal(json.sweep.zoneCrashes.length, 1);
  assert.equal(json.sweep.zoneCrashes[0].zone, 'Asia/Tokyo');
  assert.match(json.sweep.zoneCrashes[0].error, /killed by SIGKILL/);
});

test('cli: twelve tests failing in the same scenarios are one group, shrunk once, with none left over the limit', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tzfuzz-cli-group-'));
  mkdirSync(path.join(dir, 'test'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test "test/*.test.js"' } }));
  const names = Array.from({ length: 12 }, (_, i) => `t${String(i + 1).padStart(2, '0')}`);
  const body = names.map((name) => `test('${name}', () => {\n  const now = new Date();\n  const pad = (n) => String(n).padStart(2, '0');\n  assert.equal(now.toISOString().slice(0, 10), \`\${now.getFullYear()}-\${pad(now.getMonth() + 1)}-\${pad(now.getDate())}\`);\n});`).join('\n');
  writeFileSync(path.join(dir, 'test/same.test.js'), `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n${body}\n`);
  const result = cli([dir, '--zones', 'Asia/Tokyo,UTC', '--preset', 'quick', '--year', '2026']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /: 12 new failures in 1 group\n {2}✖ 12 tests fail in the same scenarios\n {4}fails 2026-06-15 00:00–09:00 local in Asia\/Tokyo/);
  assert.match(result.stdout, /\n {4}- test\/same\.test\.js > t05\n {4}- and 7 more\n/);
  assert.doesNotMatch(result.stdout, /over the limit/);
  const json = JSON.parse(readFileSync(path.join(dir, '.tzfuzz/report.json'), 'utf8'));
  assert.deepEqual(json.shrunk.map((entry) => [entry.test.id, entry.outcome]), [['test/same.test.js > t01', 'shrunk']]);
  assert.equal(json.groups.length, 1);
  assert.equal(json.groups[0].tests.length, 12);
  assert.match(json.groups[0].tests[11].message, /Expected values to be strictly equal/);
});

test('cli: Ctrl-C stops tzfuzz with exit 130 and leaves no test process running', async () => {
  const dir = copyOf('node-hang');
  const pidFile = path.join(dir, 'hang.pid');
  const child = spawn(process.execPath, [CLI, dir, '--zones', 'UTC', '--preset', 'quick', '--concurrency', '1'], { env: { ...process.env, HANG_PID_FILE: pidFile } });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await sleep(100);
  const hangPid = Number(readFileSync(pidFile, 'utf8'));
  child.kill('SIGINT');
  assert.deepEqual(await exited, { code: 130, signal: null });
  assert.match(stderr, /tzfuzz: stopped/);
  await sleep(300);
  assert.throws(() => process.kill(hangPid, 0), { code: 'ESRCH' });
});

test('registerSpecifier: tzfuzz/register only when the project resolves it to this same file', () => {
  assert.equal(registerSpecifier(fixture('node-basic')), REGISTER_URL);
  const linked = mkdtempSync(path.join(tmpdir(), 'tzfuzz-linked-'));
  mkdirSync(path.join(linked, 'node_modules'));
  symlinkSync(ROOT, path.join(linked, 'node_modules/tzfuzz'));
  writeFileSync(path.join(linked, 'package.json'), '{}');
  assert.equal(registerSpecifier(linked), 'tzfuzz/register');
  const other = mkdtempSync(path.join(tmpdir(), 'tzfuzz-other-'));
  mkdirSync(path.join(other, 'node_modules/tzfuzz/dist/clock'), { recursive: true });
  writeFileSync(path.join(other, 'node_modules/tzfuzz/package.json'), JSON.stringify({ name: 'tzfuzz', type: 'module', exports: { './register': './dist/clock/register.js' } }));
  writeFileSync(path.join(other, 'node_modules/tzfuzz/dist/clock/register.js'), '');
  writeFileSync(path.join(other, 'package.json'), '{}');
  assert.equal(registerSpecifier(other), REGISTER_URL);
  rmSync(linked, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

test('cli: only a low-confidence failure (it didn’t fail again alone) exits 0 and is reported as low confidence', () => {
  const dir = copyOf('node-once');
  const result = cli([dir, '--zones', 'Asia/Kolkata', '--preset', 'quick', '--year', '2026'], { ONCE_STATE_DIR: mkdtempSync(path.join(tmpdir(), 'tzfuzz-once-')) });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /: 0 new failures\n/);
  assert.match(result.stdout, /low confidence \(failed, but not when re-run alone\): test\/once\.test\.js > fails only the first time it runs in Kolkata/);
});

test('cli: outside a terminal, progress prints about every 10%, not every run', () => {
  const dir = copyOf('node-basic');
  const result = cli([dir, '--preset', 'quick', '--year', '2026', '--no-shrink']);
  assert.equal(result.status, 1, result.stderr);
  const scenarioLines = result.stderr.split('\n').filter((line) => / scenario /.test(line));
  const total = Number(/\[\d+\/(\d+)\] scenario /.exec(scenarioLines[0])[1]);
  assert.ok(total >= 20, `${total} scenarios`);
  assert.ok(scenarioLines.length <= 11, `${scenarioLines.length} lines for ${total} scenarios`);
  assert.match(scenarioLines.at(-1), new RegExp(`^\\[${total}/${total}\\] scenario `));
});

test('reproCommand: uses tzfuzz/register when the project has this tzfuzz installed', () => {
  const linked = mkdtempSync(path.join(tmpdir(), 'tzfuzz-linked-'));
  mkdirSync(path.join(linked, 'node_modules'));
  symlinkSync(ROOT, path.join(linked, 'node_modules/tzfuzz'));
  writeFileSync(path.join(linked, 'package.json'), '{}');
  const adapter = { name: 'fake', detect: () => true, parse: () => [], command: () => ({ args: ['--test'], env: {} }) };
  const scenario = { id: 'UTC@noon', zone: 'UTC', key: 'noon', category: 'noon', instant: Date.UTC(2026, 5, 15, 12), tick: true, wallKind: 'exact', label: 'noon' };
  const repro = reproCommand(linked, adapter, { scenario, result: { id: 't > x', title: 'x' }, rerunMs: 100 }, scenario.instant);
  assert.match(repro, / NODE_OPTIONS='--import tzfuzz\/register' /);
  rmSync(linked, { recursive: true, force: true });
});
