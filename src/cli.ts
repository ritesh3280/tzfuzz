#!/usr/bin/env node
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ADAPTERS, detectAdapter } from './adapters/index.js';
import { pytestAdapter } from './adapters/pytest.js';
import type { Adapter } from './adapters/types.js';
import { reportJson, reportMarkdown, terminalSummary, type ReportInput, type ReportOptions } from './report.js';
import type { RunTarget } from './runner.js';
import { buildScenarios, type Preset } from './scenarios.js';
import { shrink, type ShrinkProgress } from './shrink.js';
import { confirmedGroups, isConfirmed, sweep, type SweepProgress } from './sweep.js';

const USAGE = 'usage: tzfuzz [dir] [--preset quick|standard|deep] [--zones a,b] [--runner node|vitest|pytest] [--python path] [--concurrency n] [--year y] [--no-shrink]';
const PRESETS: readonly Preset[] = ['quick', 'standard', 'deep'];
const RUNNERS: Record<string, string> = { node: 'node:test', vitest: 'vitest', pytest: 'pytest' };
const BUILD_FIRST =
  'tzfuzz runs your test runner directly, so npm steps like "pretest" don\'t run; build first if your tests need it.';

class UsageError extends Error {}

interface CliOptions extends Omit<ReportOptions, 'runner'> {
  runner?: string;
  python?: string;
}

function parseOptions(argv: string[]): CliOptions | 'help' {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    allowNegative: true,
    options: {
      preset: { type: 'string', default: 'standard' },
      zones: { type: 'string' },
      runner: { type: 'string' },
      python: { type: 'string' },
      concurrency: { type: 'string', default: '2' },
      year: { type: 'string', default: String(new Date().getUTCFullYear()) },
      shrink: { type: 'boolean', default: true },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) return 'help';
  if (positionals.length > 1) throw new UsageError(`expected one project folder, got ${positionals.length}: ${positionals.join(' ')}`);
  const dir = path.resolve(positionals[0] ?? '.');
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new UsageError(`not a folder: ${dir}`);
  if (!PRESETS.includes(values.preset as Preset)) throw new UsageError(`--preset must be quick, standard or deep, got ${values.preset}`);
  if (values.runner !== undefined && !(values.runner in RUNNERS)) throw new UsageError(`--runner must be node or vitest, got ${values.runner} (or pytest, for Python projects)`);
  if (!/^[1-9]\d*$/.test(values.concurrency)) throw new UsageError(`--concurrency must be a whole number of at least 1, got ${values.concurrency}`);
  if (!/^\d{4}$/.test(values.year)) throw new UsageError(`--year must be a four-digit year, got ${values.year}`);
  const zones = values.zones?.split(',').map((zone) => zone.trim()).filter(Boolean);
  if (zones !== undefined && zones.length === 0) throw new UsageError('--zones needs at least one zone, for example --zones Asia/Tokyo,UTC');
  return {
    dir,
    preset: values.preset as Preset,
    ...(zones ? { zones } : {}),
    ...(values.runner ? { runner: values.runner } : {}),
    ...(values.python ? { python: values.python } : {}),
    concurrency: Number(values.concurrency),
    year: Number(values.year),
    shrink: values.shrink,
  };
}

function chooseAdapter(options: CliOptions): Adapter {
  const adapter = options.runner === undefined ? detectAdapter(options.dir) : (ADAPTERS.find((candidate) => candidate.name === RUNNERS[options.runner as string]) as Adapter);
  if (options.python === undefined) return adapter;
  if (adapter.name !== 'pytest') throw new UsageError(`--python only applies to pytest projects, and ${options.dir} runs ${adapter.name}`);
  return pytestAdapter(options.python);
}

const targetLabel = (target: RunTarget) => (target === null ? 'baseline' : 'clockOnly' in target ? (target.tick ? 'clock control' : 'frozen clock control') : `${target.zone} ${target.key}`);

function progressLine(write: (text: string) => void, inTerminal: boolean) {
  let shown = '';
  return {
    show(line: string, phase: string, done: number, total: number) {
      if (inTerminal) {
        write(`\r\u001b[2K${line}`);
        return;
      }
      const step = `${phase}:${Math.floor((done * 10) / total)}`;
      if (step === shown && done !== total) return;
      shown = step;
      write(`${line}\n`);
    },
    clear() {
      if (inTerminal) write('\r\u001b[2K');
    },
  };
}

async function run(argv: string[]): Promise<number> {
  const write = (text: string) => process.stderr.write(text);
  let options: CliOptions | 'help';
  try {
    options = parseOptions(argv);
  } catch (error) {
    write(`tzfuzz: ${(error as Error).message}\n${USAGE}\n`);
    return 2;
  }
  if (options === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const adapter = chooseAdapter(options);
  const scenarios = buildScenarios({ preset: options.preset, zones: options.zones, year: options.year });
  const progress = progressLine(write, process.stderr.isTTY === true);
  const startedAt = Date.now();
  let sweepResult;
  try {
    sweepResult = await sweep(options.dir, adapter, scenarios, {
      year: options.year,
      concurrency: options.concurrency,
      onProgress: (p: SweepProgress) =>
        progress.show(`[${p.done}/${p.total}] ${p.phase} ${targetLabel(p.scenario)}${p.newFailures ? ` … ${p.newFailures} new failures` : ''}`, p.phase, p.done, p.total),
    });
  } catch (error) {
    progress.clear();
    const message = (error as Error).message;
    const crashed = /killed by SIG|timed out|browser mode/.test(message);
    write(`${message}\n${message.includes("didn't run normally") && !crashed ? `${BUILD_FIRST}\n` : ''}`);
    return 2;
  }
  const shrunk = options.shrink
    ? await shrink(confirmedGroups(sweepResult.failuresByTestId).map(([first]) => first), {
        dir: options.dir,
        adapter,
        year: options.year,
        concurrency: options.concurrency,
        onProgress: (p: ShrinkProgress) => progress.show(`[${p.done}/${p.total}] shrinking ${p.test.id}`, 'shrink', p.done, p.total),
      })
    : [];
  progress.clear();
  const reportDir = path.join(options.dir, '.tzfuzz');
  const files = [path.join(reportDir, 'report.md'), path.join(reportDir, 'report.json')];
  const version = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  const input: ReportInput = {
    version,
    options: { ...options, runner: adapter.name },
    sweep: sweepResult,
    shrunk,
    scenarioCount: scenarios.length,
    startedAt,
    finishedAt: Date.now(),
    writtenTo: files,
  };
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(files[0], reportMarkdown(input));
  writeFileSync(files[1], reportJson(input));
  process.stdout.write(`${terminalSummary(input)}\n`);
  const confirmed = sweepResult.failuresByTestId.some(isConfirmed);
  return confirmed || sweepResult.zoneCrashes ? 1 : 0;
}

process.on('SIGINT', () => {
  process.stderr.write('\ntzfuzz: stopped\n');
  process.exit(130);
});
process.on('SIGTERM', () => {
  process.stderr.write('\ntzfuzz: stopped\n');
  process.exit(143);
});

run(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: Error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  },
);
