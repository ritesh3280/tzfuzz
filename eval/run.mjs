import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OPERATORS, applySite, findSites } from './operators.mjs';
import { FAKE_INSTANTS, MATRIX_ZONES, indexRows, killOfRow, readJsonl, rowKey } from './shared.mjs';

const evalDir = path.dirname(fileURLToPath(import.meta.url));
const tzfuzzRoot = path.resolve(evalDir, '..');
const tzfuzzCli = path.join(tzfuzzRoot, 'dist', 'cli.js');
const MUTANTS_DIRECTORY = path.join(evalDir, 'mutants');
const corpus =JSON.parse(readFileSync(path.join(evalDir, 'corpus.json'), 'utf8'));

const CRASH_MESSAGE = /is not a function|is not defined|Cannot read propert|SyntaxError|Unexpected token/;
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', '.next', '.turbo', '.tzfuzz', '__tests__', '__mocks__', 'test', 'tests', 'e2e', 'fixtures', 'mocks', 'stories']);
const TEST_FILE = /(\.|-)(test|spec|stories|bench|d)\.[cm]?[jt]sx?$|\.config\.[cm]?[jt]s$/;

function parseArguments(argv) {
  const [command, ...rest] = argv;
  const options = { command };
  for (let index = 0; index < rest.length; index += 2) options[rest[index].replace(/^--/, '')] = rest[index + 1];
  return {
    command,
    work: path.resolve(options.work ?? path.join(evalDir, 'work')),
    results: path.resolve(options.results ?? path.join(evalDir, 'results')),
    repos: options.repos ? options.repos.split(',') : corpus.repos.map((entry) => entry.name),
    limit: options.limit ? Number(options.limit) : Infinity,
    methods: options.methods ? options.methods.split(',') : ['plain', 'zone', 'faketime', 'tzfuzz-quick', 'tzfuzz-standard'],
    cap: options.cap ? Number(options.cap) : corpus.mutantsPerRepo,
  };
}

function exec(command, args, cwd, extraEnv = {}) {
  const outcome = spawnSync(command, args, { cwd, encoding: 'utf8', env: { ...process.env, ...extraEnv }, maxBuffer: 64 * 1024 * 1024 });
  if (outcome.status !== 0) throw new Error(`${command} ${args.join(' ')} failed in ${cwd}: ${outcome.stderr || outcome.error}`);
  return outcome.stdout;
}

const projectDir = (work, entry) => path.join(work, entry.name, entry.subdir);
const cloneDir = (work, entry) => path.join(work, entry.name);

function installCommand(dir) {
  const manager = existsSync(path.join(dir, 'package.json')) ? JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).packageManager : undefined;
  const pnpmVersion = manager?.startsWith('pnpm@') ? manager.slice(5).split('+')[0] : 'latest';
  if (existsSync(path.join(dir, 'pnpm-lock.yaml'))) return ['npx', ['-y', `pnpm@${pnpmVersion}`, 'install', '--frozen-lockfile']];
  if (existsSync(path.join(dir, 'package-lock.json'))) return ['npm', ['ci', '--no-audit', '--no-fund']];
  if (existsSync(path.join(dir, 'yarn.lock'))) return ['npx', ['-y', 'yarn@1', 'install', '--frozen-lockfile']];
  return ['npm', ['install', '--no-audit', '--no-fund']];
}

function prepare(work, entry) {
  const dir = cloneDir(work, entry);
  if (!existsSync(path.join(dir, '.git'))) {
    mkdirSync(dir, { recursive: true });
    exec('git', ['init', '-q'], dir);
    exec('git', ['remote', 'add', 'origin', `https://github.com/${entry.repo}.git`], dir);
    exec('git', ['fetch', '-q', '--depth', '1', 'origin', entry.sha], dir);
    exec('git', ['checkout', '-q', 'FETCH_HEAD'], dir);
    const [command, args] = installCommand(dir);
    exec(command, args, dir);
  }
  if (entry.testScript) {
    const packageFile = path.join(projectDir(work, entry), 'package.json');
    const manifest = JSON.parse(readFileSync(packageFile, 'utf8'));
    manifest.scripts = { ...manifest.scripts, test: entry.testScript };
    writeFileSync(packageFile, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  console.log(`prepared ${entry.name} at ${exec('git', ['rev-parse', 'HEAD'], dir).trim()}`);
}

function sourceRoots(root) {
  const conventional = ['src', 'lib'].map((name) => path.join(root, name)).filter((candidate) => existsSync(candidate));
  return conventional.length > 0 ? conventional : [root];
}

function* sourceFiles(root, directory = root) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    if (item.isDirectory() && !SKIPPED_DIRECTORIES.has(item.name) && !item.name.startsWith('.')) yield* sourceFiles(root, path.join(directory, item.name));
    else if (item.isFile() && SOURCE_EXTENSIONS.has(path.extname(item.name)) && !TEST_FILE.test(item.name)) yield path.join(directory, item.name);
  }
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(items, random) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

function roundRobinByOperator(sites, cap, random) {
  const queues = OPERATORS.map((operator) => shuffled(sites.filter((site) => site.operator === operator.id), random));
  const chosen = [];
  while (chosen.length < cap && queues.some((queue) => queue.length > 0)) {
    for (const queue of queues) if (queue.length > 0 && chosen.length < cap) chosen.push(queue.shift());
  }
  return chosen;
}

function* allFiles(directory) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    if (item.isDirectory() && !['node_modules', '.git', 'dist', 'build', '.tzfuzz'].includes(item.name)) yield* allFiles(path.join(directory, item.name));
    else if (item.isFile()) yield path.join(directory, item.name);
  }
}

function zonePinning(root) {
  const candidates = [...allFiles(root)].filter((file) => /(\.(test|spec)|setup[^/]*)\.[cm]?[jt]sx?$/.test(file));
  const pinning = candidates.filter((file) => /env\.TZ\b|\bTZ=|stubEnv\(\s*['"]TZ/.test(readFileSync(file, 'utf8')));
  return { testAndSetupFiles: candidates.length, pinningTz: pinning.map((file) => path.relative(root, file).split(path.sep).join('/')) };
}

function lineOf(source, offset) {
  return source.slice(0, offset).split('\n').length;
}

function findMutants(work, entry, cap) {
  const root = projectDir(work, entry);
  const sites = [];
  const siteCounts = Object.fromEntries(OPERATORS.map((operator) => [operator.id, 0]));
  for (const file of sourceRoots(root).flatMap((sourceRoot) => [...sourceFiles(sourceRoot)])) {
    const source = readFileSync(file, 'utf8');
    const relative = path.relative(root, file).split(path.sep).join('/');
    for (const site of findSites(source)) {
      siteCounts[site.operator] += 1;
      sites.push({ ...site, file: relative, line: lineOf(source, site.start), fileHash: sha256(source), original: source.slice(site.start, site.end) });
    }
  }
  const random = seededRandom(corpus.seed ^ Number.parseInt(sha256(entry.name).slice(0, 8), 16));
  const mutants = roundRobinByOperator(sites, cap, random).map((site, index) => ({ id: `${entry.name}#${index + 1}`, repo: entry.name, ...site }));
  return { siteCounts, totalSites: sites.length, zonePinning: zonePinning(root), mutants };
}

function sitesCommand(options) {
  mkdirSync(MUTANTS_DIRECTORY, { recursive: true });
  for (const entry of corpus.repos.filter((candidate) => options.repos.includes(candidate.name))) {
    const found = findMutants(options.work, entry, options.cap);
    writeFileSync(path.join(MUTANTS_DIRECTORY, `${entry.name}.json`), `${JSON.stringify({ repo: entry.name, sha: entry.sha, ...found }, null, 2)}\n`);
    console.log(entry.name, found.totalSites, 'sites', JSON.stringify(found.siteCounts), `${found.mutants.length} sampled`);
  }
}

function plainRunner() {
  return import(pathToFileURL(path.join(tzfuzzRoot, 'dist', 'index.js')).href);
}

function withEnvironment(changes, action) {
  const saved = Object.fromEntries(Object.keys(changes).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(changes)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return action().finally(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

async function plainRow({ tzfuzz, dir, adapter, row, environment, timeoutMs }) {
  const run = await withEnvironment(environment, () => tzfuzz.runScenario(dir, adapter, null, { timeoutMs }));
  const failed = run.tests.filter((test) => test.status === 'failed');
  return {
    method: row,
    status: run.status,
    error: run.error?.slice(0, 300),
    total: run.tests.length,
    failed: failed.map((test) => test.id),
    samples: failed.slice(0, 3).map((test) => ({ id: test.id, message: (test.message ?? '').slice(0, 300) })),
    durationMs: run.durationMs,
  };
}

function tzfuzzRow({ dir, preset, timeoutMs }) {
  rmSync(path.join(dir, '.tzfuzz'), { recursive: true, force: true });
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tzfuzzCli, dir, '--preset', preset, '--no-shrink', '--concurrency', '2'], {
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'TZ')),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output = (output + chunk).slice(-8000)));
    child.stderr.on('data', (chunk) => (output = (output + chunk).slice(-8000)));
    const timer = setTimeout(() => process.kill(-child.pid, 'SIGKILL'), timeoutMs);
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      const reportFile = path.join(dir, '.tzfuzz', 'report.json');
      const method = `tzfuzz-${preset}`;
      if (!existsSync(reportFile)) {
        resolve({ method, status: 'error', error: `exit ${exitCode}: ${output.slice(-300)}`, failed: [], lowConfidence: [], durationMs });
        return;
      }
      const { sweep } = JSON.parse(readFileSync(reportFile, 'utf8'));
      const failures = Object.values(sweep.failuresByTestId);
      const confirmed = failures.filter((failure) => failure.scenariosInOrder.some((entry) => entry.confirmation === 'confirmed'));
      resolve({
        method,
        status: 'ok',
        exitCode,
        compared: sweep.baseline.comparable,
        excluded: sweep.baseline.excluded.length,
        failed: confirmed.map((failure) => failure.test.id),
        lowConfidence: failures.filter((failure) => !confirmed.includes(failure)).map((failure) => failure.test.id),
        samples: confirmed.slice(0, 3).map((failure) => ({ id: failure.test.id, scenarios: failure.scenariosInOrder.slice(0, 4).map((entry) => entry.scenario.id) })),
        runs: sweep.stats.runs,
        durationMs,
      });
    });
  });
}

function restoreFile(dir, mutant, original) {
  writeFileSync(path.join(dir, mutant.file), original);
}

function crashed(row, controlRow) {
  const verdict = killOfRow(row, controlRow);
  const knownFailing = new Set(controlRow.failed);
  const fresh = row.samples.filter((sample) => !knownFailing.has(sample.id));
  return verdict.killed && fresh.length > 0 && fresh.every((sample) => CRASH_MESSAGE.test(sample.message ?? ''));
}

async function runCommand(options) {
  const tzfuzz = await plainRunner();
  mkdirSync(options.results, { recursive: true });
  const faketimeLibrary = process.env.FAKETIME_LIB;
  for (const entry of corpus.repos.filter((candidate) => options.repos.includes(candidate.name))) {
    const dir = projectDir(options.work, entry);
    const outputFile = path.join(options.results, `${entry.name}.jsonl`);
    const done = indexRows(readJsonl(outputFile));
    const mutantsFile = JSON.parse(readFileSync(path.join(MUTANTS_DIRECTORY, `${entry.name}.json`), 'utf8'));
    const mutants = mutantsFile.mutants.slice(0, options.limit);
    const adapter = tzfuzz.detectAdapter(dir);
    const record = (mutant, row) => {
      const complete = { repo: entry.name, mutant, ...row };
      appendFileSync(outputFile, `${JSON.stringify(complete)}\n`);
      done.set(rowKey(complete), complete);
      console.log(`${entry.name} ${mutant} ${row.method} ${row.status} failed=${row.failed?.length ?? '-'} ${Math.round((row.durationMs ?? 0) / 1000)}s`);
      return complete;
    };
    const has = (mutant, method) => done.get(`${entry.name}|${mutant}|${method}`);
    const timeoutMs = 120_000;

    const stages = [
      ...(options.methods.includes('plain') ? [{ row: 'plain', environment: {} }] : []),
      ...(options.methods.includes('zone') ? MATRIX_ZONES.map((zone) => ({ row: `zone:${zone}`, environment: { TZ: zone } })) : []),
      ...(options.methods.includes('faketime') && faketimeLibrary
        ? MATRIX_ZONES.flatMap((zone) =>
            FAKE_INSTANTS.map((instant) => ({
              row: `faketime:${zone}@${instant}`,
              environment: { TZ: zone, LD_PRELOAD: faketimeLibrary, FAKETIME: `@${instant}`, FAKETIME_DONT_RESET: '1' },
            })),
          )
        : []),
    ];
    const presets = ['quick', 'standard'].filter((preset) => options.methods.includes(`tzfuzz-${preset}`));

    const runMutant = async (mutantId) => {
      for (const stage of stages) {
        if (has(mutantId, stage.row)) continue;
        const row = await plainRow({ tzfuzz, dir, adapter, row: stage.row, environment: stage.environment, timeoutMs });
        record(mutantId, row);
        if (mutantId !== 'control' && stage.row === 'zone:UTC') {
          const control = has('control', 'zone:UTC');
          if (control && crashed(row, control) && !has(mutantId, 'screen')) {
            record(mutantId, { method: 'screen', status: 'ok', invalid: true, reason: 'crash under UTC', failed: [], durationMs: 0 });
            return;
          }
        }
      }
      const hung = stages.some((stage) => has(mutantId, stage.row)?.error?.startsWith('timed out'));
      for (const preset of presets) {
        if (has(mutantId, `tzfuzz-${preset}`)) continue;
        if (hung) {
          record(mutantId, { method: `tzfuzz-${preset}`, status: 'skipped', reason: 'a plain run timed out', failed: [], durationMs: 0 });
          continue;
        }
        const controlRow = has('control', `tzfuzz-${preset}`);
        const budget = Math.max(600_000, 6 * (controlRow?.durationMs ?? 0));
        record(mutantId, await tzfuzzRow({ dir, preset, timeoutMs: budget }));
      }
    };

    for (const mutant of mutantsFile.mutants) restoreIfDirty(dir, mutant);
    await runMutant('control');
    for (const mutant of mutants) {
      if (has(mutant.id, 'screen')?.invalid) continue;
      const file = path.join(dir, mutant.file);
      const original = readFileSync(file, 'utf8');
      if (sha256(original) !== mutant.fileHash) throw new Error(`${mutant.file} no longer matches the recorded hash`);
      writeFileSync(file, applySite(original, mutant));
      try {
        await runMutant(mutant.id);
      } finally {
        restoreFile(dir, mutant, original);
      }
    }
  }
}

function restoreIfDirty(dir, mutant) {
  const file = path.join(dir, mutant.file);
  if (sha256(readFileSync(file, 'utf8')) === mutant.fileHash) return;
  const root = exec('git', ['rev-parse', '--show-toplevel'], dir).trim();
  exec('git', ['checkout', '--', path.relative(root, file)], root);
  if (sha256(readFileSync(file, 'utf8')) !== mutant.fileHash) throw new Error(`${mutant.file} differs from the recorded hash after a restore`);
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.command === 'prepare') {
    for (const entry of corpus.repos.filter((candidate) => options.repos.includes(candidate.name))) prepare(options.work, entry);
  } else if (options.command === 'sites') {
    sitesCommand(options);
  } else if (options.command === 'run') {
    await runCommand(options);
  } else {
    console.error('usage: node eval/run.mjs prepare|sites|run [--work dir] [--results dir] [--repos a,b] [--limit n] [--methods plain,zone,faketime,tzfuzz-quick,tzfuzz-standard] [--cap n]');
    process.exit(2);
  }
}

main();
