import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPERATORS, applySite, findSites } from './operators.mjs';
import { HOME_ZONE, MATRIX_METHODS, METHOD_NAMES, newFailures, readJsonl, rowKey, seededRandom, shuffled } from './shared.mjs';

const evalDir = path.dirname(fileURLToPath(import.meta.url));
const tzfuzzRoot = path.resolve(evalDir, '..');
const tzfuzzCli = path.join(tzfuzzRoot, 'dist', 'cli.js');
const oneRun = path.join(evalDir, 'one-run.mjs');
const mutantsDirectory = path.join(evalDir, 'mutants');
const corpus = JSON.parse(readFileSync(path.join(evalDir, 'corpus.json'), 'utf8'));

const CONCURRENCY = 2;
const CONFIRMATION_ATTEMPTS = 3;
const PROBE = 'throw new Error("eval-probe");\n';
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
const SKIPPED_DIRECTORIES = new Set(
  'node_modules dist build out coverage __tests__ __mocks__ test tests e2e fixtures mocks stories scripts docs examples example bench benchmarks public demo playground'.split(' '),
);
const TEST_OR_CONFIG_FILE = /(\.|-)(test|spec|stories|bench|d)\.[cm]?[jt]sx?$|\.config\.[cm]?[jt]s$/;
const ZONE_PINNING = /env\.TZ\s*(\?\?|\|\|)?=|\bTZ=|stubEnv\(\s*['"]TZ/;

function parseArguments(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 2) options[rest[index].replace(/^--/, '')] = rest[index + 1];
  return {
    command,
    work: path.resolve(options.work ?? path.join(evalDir, 'work')),
    results: path.resolve(options.results ?? path.join(evalDir, 'results')),
    repos: corpus.repos.filter((entry) => !options.repos || options.repos.split(',').includes(entry.name)),
    limit: options.limit ? Number(options.limit) : undefined,
    methods: options.methods ? options.methods.split(',') : METHOD_NAMES,
  };
}

function exec(command, args, cwd) {
  const outcome = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (outcome.status !== 0) throw new Error(`${command} ${args.join(' ')} failed in ${cwd}: ${outcome.stderr || outcome.error}`);
  return outcome.stdout;
}

const cloneDirectory = (work, entry) => path.join(work, entry.name);
const projectDirectory = (work, entry) => path.join(work, entry.name, entry.subdir);

function clone(work, entry) {
  const directory = cloneDirectory(work, entry);
  if (!existsSync(path.join(directory, '.git'))) {
    mkdirSync(directory, { recursive: true });
    exec('git', ['init', '-q'], directory);
    exec('git', ['remote', 'add', 'origin', `https://github.com/${entry.repo}.git`], directory);
    exec('git', ['fetch', '-q', '--depth', '1', 'origin', entry.sha], directory);
    exec('git', ['checkout', '-q', 'FETCH_HEAD'], directory);
  }
  console.log(`cloned ${entry.name} at ${entry.sha}`);
}

function installCommand(directory) {
  const manifestFile = path.join(directory, 'package.json');
  const manager = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, 'utf8')).packageManager : undefined;
  const pnpmVersion = manager?.startsWith('pnpm@') ? manager.slice(5).split('+')[0] : 'latest';
  if (existsSync(path.join(directory, 'pnpm-lock.yaml'))) return ['npx', ['-y', `pnpm@${pnpmVersion}`, 'install', '--frozen-lockfile']];
  if (existsSync(path.join(directory, 'package-lock.json'))) return ['npm', ['ci', '--no-audit', '--no-fund']];
  if (existsSync(path.join(directory, 'yarn.lock'))) return ['npx', ['-y', 'yarn@1', 'install', '--frozen-lockfile']];
  return ['npm', ['install', '--no-audit', '--no-fund']];
}

function prepare(work, entry) {
  clone(work, entry);
  const [command, args] = installCommand(cloneDirectory(work, entry));
  exec(command, args, cloneDirectory(work, entry));
  if (entry.testScript) {
    const manifestFile = path.join(projectDirectory(work, entry), 'package.json');
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    manifest.scripts = { ...manifest.scripts, test: entry.testScript };
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  console.log(`installed ${entry.name}`);
}

function* filesUnder(directory, skipped) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, item.name);
    if (item.isDirectory() && !skipped.has(item.name) && !item.name.startsWith('.')) yield* filesUnder(full, skipped);
    else if (item.isFile()) yield full;
  }
}

function sourceFiles(root, entry) {
  const named = entry.sourceDirs ?? ['src', 'lib'].filter((name) => existsSync(path.join(root, name)));
  const roots = named.length > 0 ? named.map((name) => path.join(root, name)) : [root];
  return roots
    .flatMap((sourceRoot) => [...filesUnder(sourceRoot, SKIPPED_DIRECTORIES)])
    .filter((file) => SOURCE_EXTENSIONS.has(path.extname(file)) && !TEST_OR_CONFIG_FILE.test(path.basename(file)))
    .sort();
}

function testFilesPinningZone(root) {
  return [...filesUnder(root, new Set(['node_modules', 'dist', 'build']))]
    .filter((file) => /(\.(test|spec)|setup[^/]*|\.config)\.[cm]?[jt]sx?$|package\.json$/.test(file))
    .filter((file) => ZONE_PINNING.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(root, file).split(path.sep).join('/'));
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function roundRobinByOperator(sites, random) {
  const queues = OPERATORS.map((operator) => shuffled(sites.filter((site) => site.operator === operator.id), random));
  const ordered = [];
  while (queues.some((queue) => queue.length > 0)) {
    for (const queue of queues) if (queue.length > 0) ordered.push(queue.shift());
  }
  return ordered;
}

function findMutants(work, entry) {
  const root = projectDirectory(work, entry);
  const sites = sourceFiles(root, entry).flatMap((file) => {
    const source = readFileSync(file, 'utf8');
    const relative = path.relative(root, file).split(path.sep).join('/');
    return findSites(source).map((site) => ({
      ...site,
      file: relative,
      line: source.slice(0, site.start).split('\n').length,
      fileHash: sha256(source),
      original: source.slice(site.start, site.end),
    }));
  });
  const random = seededRandom(corpus.seed ^ Number.parseInt(sha256(entry.name).slice(0, 8), 16));
  return {
    siteCounts: Object.fromEntries(OPERATORS.map(({ id }) => [id, sites.filter((site) => site.operator === id).length])),
    totalSites: sites.length,
    filesWithSites: new Set(sites.map((site) => site.file)).size,
    testFilesPinningZone: testFilesPinningZone(root),
    mutants: roundRobinByOperator(sites, random).map((site, index) => ({ id: `${entry.name}#${index + 1}`, ...site })),
  };
}

function sites(options, entry) {
  mkdirSync(mutantsDirectory, { recursive: true });
  const found = findMutants(options.work, entry);
  writeFileSync(path.join(mutantsDirectory, `${entry.name}.json`), `${JSON.stringify({ repo: entry.name, sha: entry.sha, ...found }, null, 2)}\n`);
  console.log(`${entry.name}: ${found.totalSites} sites in ${found.filesWithSites} files, ${found.testFilesPinningZone.length} files pin TZ`);
}

const readMutants = (entry) => JSON.parse(readFileSync(path.join(mutantsDirectory, `${entry.name}.json`), 'utf8')).mutants;

const withoutZone = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'TZ'));

function capture(command, args, { environment, timeoutMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, args, { env: { ...withoutZone(), TZ: HOME_ZONE, ...environment }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const keep = (chunk) => (output = (output + chunk).slice(-4_000_000));
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => process.kill(-child.pid, 'SIGKILL'), timeoutMs);
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, output, wallMs: Date.now() - started });
    });
  });
}

async function runSuite(directory, environment, timeoutMs) {
  const { output, wallMs, exitCode } = await capture(process.execPath, [oneRun, directory, String(timeoutMs)], { environment, timeoutMs: timeoutMs + 30_000 });
  const line = output.split('\n').findLast((candidate) => candidate.startsWith('eval-run:'));
  if (line) return JSON.parse(line.slice('eval-run:'.length));
  return { status: 'error', error: `exit ${exitCode}: ${output.slice(-300)}`, total: 0, failed: ['(the run crashed or timed out)'], messages: [], durationMs: wallMs };
}

async function inParallel(items, work) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return results;
}

async function runConfigs(directory, configs, timeoutMs) {
  const started = Date.now();
  const runs = await inParallel(configs, (config) => runSuite(directory, config.environment, timeoutMs));
  return {
    failed: runs.flatMap((run, index) => run.failed.map((id) => `${configs[index].key}|${id}`)),
    errors: runs.flatMap((run, index) => (run.status === 'ok' ? [] : [`${configs[index].key}: ${run.error}`])),
    messages: runs.flatMap((run) => run.messages).slice(0, 3),
    suiteRuns: runs.length,
    wallMs: Date.now() - started,
  };
}

async function confirm(directory, configs, fresh, timeoutMs) {
  const started = Date.now();
  const keys = [...new Set(fresh.map((id) => id.slice(0, id.indexOf('|'))))].slice(0, CONFIRMATION_ATTEMPTS);
  let suiteRuns = 0;
  for (const key of keys) {
    const rerun = await runConfigs(directory, [configs.find((config) => config.key === key)], timeoutMs);
    suiteRuns += 1;
    if (rerun.failed.some((id) => fresh.includes(id))) return { killed: true, suiteRuns, wallMs: Date.now() - started };
  }
  return { killed: false, suiteRuns, wallMs: Date.now() - started };
}

async function matrixControl(directory, configs, timeoutMs) {
  const first = await runConfigs(directory, configs, timeoutMs);
  const second = await runConfigs(directory, configs, timeoutMs);
  return {
    status: 'ok',
    failed: [...new Set([...first.failed, ...second.failed])],
    errors: [...first.errors, ...second.errors],
    suiteRuns: first.suiteRuns + second.suiteRuns,
    wallMs: first.wallMs + second.wallMs,
  };
}

async function matrixMutant(directory, configs, control, timeoutMs) {
  const batch = await runConfigs(directory, configs, timeoutMs);
  const fresh = newFailures(batch.failed, control.failed);
  const verdict = fresh.length > 0 ? await confirm(directory, configs, fresh, timeoutMs) : { killed: false, suiteRuns: 0, wallMs: 0 };
  return {
    status: 'ok',
    killed: verdict.killed,
    flaky: fresh.length > 0 && !verdict.killed,
    newFailures: fresh.slice(0, 10),
    messages: batch.messages,
    errors: batch.errors,
    suiteRuns: batch.suiteRuns + verdict.suiteRuns,
    wallMs: batch.wallMs + verdict.wallMs,
  };
}

async function tzfuzzRun(directory, preset, timeoutMs) {
  rmSync(path.join(directory, '.tzfuzz'), { recursive: true, force: true });
  const { exitCode, output, wallMs } = await capture(
    process.execPath,
    [tzfuzzCli, directory, '--preset', preset, '--no-shrink', '--concurrency', String(CONCURRENCY)],
    { environment: {}, timeoutMs },
  );
  const reportFile = path.join(directory, '.tzfuzz', 'report.json');
  if (!existsSync(reportFile)) return { status: 'refused', error: `exit ${exitCode}: ${output.slice(-300)}`, failed: [], suiteRuns: 0, wallMs };
  const { sweep } = JSON.parse(readFileSync(reportFile, 'utf8'));
  const confirmed = sweep.failuresByTestId.filter((failure) => failure.scenariosInOrder.some((entry) => entry.confirmation === 'confirmed'));
  return {
    status: 'ok',
    failed: [...confirmed.map((failure) => failure.test.id), ...(sweep.zoneCrashes ?? []).map((crash) => `${crash.zone}|(every run crashed)`)],
    lowConfidence: sweep.failuresByTestId.filter((failure) => !confirmed.includes(failure)).map((failure) => failure.test.id),
    scenarios: confirmed.slice(0, 3).map((failure) => failure.scenariosInOrder.slice(0, 4).map((entry) => entry.scenario.id)),
    excluded: sweep.baseline.excluded.length,
    suiteRuns: sweep.stats.runs,
    wallMs,
  };
}

function rowStore(file) {
  const done = new Map(readJsonl(file).map((row) => [rowKey(row), row]));
  return {
    get: (mutant, method) => done.get(`${mutant}|${method}`),
    add(row) {
      appendFileSync(file, `${JSON.stringify(row)}\n`);
      done.set(rowKey(row), row);
      console.log(`${row.mutant} ${row.method} ${row.killed ?? row.status ?? ''} runs=${row.suiteRuns ?? 0} ${Math.round((row.wallMs ?? 0) / 1000)}s`);
      return row;
    },
  };
}

function restore(work, entry, mutant) {
  const file = path.join(projectDirectory(work, entry), mutant.file);
  if (sha256(readFileSync(file, 'utf8')) === mutant.fileHash) return;
  const root = cloneDirectory(work, entry);
  exec('git', ['checkout', '--', path.relative(root, file)], root);
  if (sha256(readFileSync(file, 'utf8')) !== mutant.fileHash) throw new Error(`${mutant.file} differs from the recorded hash after a restore`);
}

async function withSource(file, replacement, action) {
  const original = readFileSync(file, 'utf8');
  writeFileSync(file, replacement(original));
  try {
    return await action();
  } finally {
    writeFileSync(file, original);
  }
}

function recordRunInformation(results) {
  mkdirSync(results, { recursive: true });
  const information = {
    tzfuzzCommit: process.env.TZFUZZ_COMMIT ?? exec('git', ['rev-parse', 'HEAD'], tzfuzzRoot).trim(),
    node: process.version,
    tzdata: process.versions.tz,
    platform: `${process.platform} ${process.arch}`,
    homeZone: HOME_ZONE,
    startedAt: new Date().toISOString(),
  };
  appendFileSync(path.join(results, 'run-information.jsonl'), `${JSON.stringify(information)}\n`);
}

const TIMEOUT_FLOOR_MS = 60_000;

async function qualify(options, entry) {
  const directory = projectDirectory(options.work, entry);
  const mutants = readMutants(entry);
  for (const mutant of mutants) restore(options.work, entry, mutant);
  const plain = [];
  for (let attempt = 0; attempt < 3; attempt += 1) plain.push(await runSuite(directory, {}, 10 * TIMEOUT_FLOOR_MS));
  const alreadyFailing = new Set(plain.flatMap((run) => run.failed));
  const exercisedFiles = [];
  const files = [...new Set(mutants.map((mutant) => mutant.file))];
  for (const file of files) {
    const probed = await withSource(path.join(directory, file), (source) => PROBE + source, () => runSuite(directory, {}, TIMEOUT_FLOOR_MS));
    if (newFailures(probed.failed, [...alreadyFailing]).length > 0 || probed.status !== 'ok') exercisedFiles.push(file);
  }
  const report = {
    repo: entry.name,
    plainMs: plain.map((run) => run.durationMs),
    tests: plain[0].total,
    failing: [...alreadyFailing],
    exercisedFiles,
    unexercisedFiles: files.filter((file) => !exercisedFiles.includes(file)),
    exercisedSites: mutants.filter((mutant) => exercisedFiles.includes(mutant.file)).length,
  };
  writeFileSync(path.join(options.results, `${entry.name}.qualify.json`), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`${entry.name}: plain ${report.plainMs.join('/')} ms, ${report.failing.length} failing, ${report.exercisedSites} of ${mutants.length} sites in loaded files`);
}

const readQualification = (results, entry) => JSON.parse(readFileSync(path.join(results, `${entry.name}.qualify.json`), 'utf8'));

const timeoutFor = ({ plainMs }) => Math.max(TIMEOUT_FLOOR_MS, 5 * Math.max(...plainMs));

async function screen(options, entry) {
  const directory = projectDirectory(options.work, entry);
  const qualification = readQualification(options.results, entry);
  const timeoutMs = timeoutFor(qualification);
  const store = rowStore(path.join(options.results, `${entry.name}.screen.jsonl`));
  const home = [{ key: HOME_ZONE, environment: {} }];
  const mutants = readMutants(entry).filter((mutant) => qualification.exercisedFiles.includes(mutant.file));
  for (const mutant of mutants) restore(options.work, entry, mutant);
  const control = store.get('control', 'plain') ?? store.add({ mutant: 'control', method: 'plain', ...(await matrixControl(directory, home, timeoutMs)) });
  for (const mutant of mutants.slice(0, options.limit ?? corpus.screenCap)) {
    if (store.get(mutant.id, 'plain')) continue;
    const row = await withSource(path.join(directory, mutant.file), (source) => applySite(source, mutant), () => matrixMutant(directory, home, control, timeoutMs));
    store.add({ mutant: mutant.id, method: 'plain', ...row });
  }
}

function faketimeLibrary(methods) {
  if (!methods.includes('faketime24')) return undefined;
  const library = process.env.FAKETIME_LIB;
  if (!library || !existsSync(library)) throw new Error('faketime24 needs FAKETIME_LIB to point at libfaketime; leave it out of --methods to skip it');
  for (const { key, environment } of MATRIX_METHODS.faketime24(library)) {
    const expected = environment.FAKETIME.slice(1, 17);
    const seen = spawnSync(process.execPath, ['-p', "new Date().toLocaleString('sv-SE')"], { env: { ...process.env, ...environment }, encoding: 'utf8', timeout: 30_000 }).stdout?.trim();
    if (!seen?.startsWith(expected)) throw new Error(`libfaketime did not take effect for ${key}: Node saw ${seen}`);
  }
  return library;
}

async function compare(options, entry, library) {
  const directory = projectDirectory(options.work, entry);
  const timeoutMs = timeoutFor(readQualification(options.results, entry));
  const screened = new Map(readJsonl(path.join(options.results, `${entry.name}.screen.jsonl`)).map((row) => [row.mutant, row]));
  const survivors = readMutants(entry)
    .filter((mutant) => screened.get(mutant.id)?.killed === false && !screened.get(mutant.id).flaky)
    .slice(0, options.limit ?? corpus.survivorsPerRepo);
  const store = rowStore(path.join(options.results, `${entry.name}.jsonl`));
  for (const mutant of readMutants(entry)) restore(options.work, entry, mutant);

  const runMethod = async (mutantId, method) => {
    const control = store.get('control', method);
    if (method.startsWith('tzfuzz')) {
      const preset = method.slice('tzfuzz-'.length);
      const budget = Math.max(15 * TIMEOUT_FLOOR_MS, 6 * (control?.wallMs ?? 0));
      const row = await tzfuzzRun(directory, preset, budget);
      if (!control) return row;
      const fresh = newFailures(row.failed, control.failed);
      return { ...row, killed: row.status === 'ok' && fresh.length > 0, newFailures: fresh.slice(0, 10) };
    }
    const configs = MATRIX_METHODS[method](library);
    return control ? matrixMutant(directory, configs, control, timeoutMs) : matrixControl(directory, configs, timeoutMs);
  };

  const runAll = async (mutantId) => {
    for (const method of options.methods) {
      if (!store.get(mutantId, method)) store.add({ mutant: mutantId, method, ...(await runMethod(mutantId, method)) });
    }
  };

  await runAll('control');
  for (const mutant of survivors) {
    await withSource(path.join(directory, mutant.file), (source) => applySite(source, mutant), () => runAll(mutant.id));
  }
}

const COMMANDS = {
  clone: (options, entry) => clone(options.work, entry),
  prepare: (options, entry) => prepare(options.work, entry),
  sites,
  qualify,
  screen,
  run: compare,
};

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const action = COMMANDS[options.command];
  if (!action) {
    console.error(`usage: node eval/run.mjs ${Object.keys(COMMANDS).join('|')} [--repos a,b] [--work dir] [--results dir] [--limit n] [--methods ${METHOD_NAMES.join(',')}]`);
    process.exit(2);
  }
  const library = options.command === 'run' ? faketimeLibrary(options.methods) : undefined;
  if (['qualify', 'screen', 'run'].includes(options.command)) recordRunInformation(options.results);
  for (const entry of options.repos) await action(options, entry, library);
}

await main();
