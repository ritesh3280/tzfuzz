// A node:test reporter. tzfuzz loads it with --test-reporter and points --test-reporter-destination
// at a results file, which gets one JSON document: { tests: RawResult[] }.
import path from 'node:path';
import type { RawResult, ResultKind, TestStatus } from './types.js';

interface ReporterEvent {
  type: string;
  data: {
    name: string;
    nesting: number;
    file?: string;
    /** For test:stderr. */
    message?: string;
    skip?: unknown;
    todo?: unknown;
    details?: {
      /** 'test' or 'suite'. Missing for a hook that failed at file level. */
      type?: string;
      error?: { message?: string; failureType?: string; cause?: unknown };
    };
  };
}

const MAX_MESSAGE = 4000;
// What Node says when a file fails to load. The real error is in that file's stderr.
const GENERIC_FILE_FAILURE = 'test failed';

function messageOf(error: { message?: string; cause?: unknown } | undefined): string {
  // node:test wraps the thrown error; the real one is the cause.
  const cause = error?.cause as { message?: unknown } | string | undefined;
  const text = typeof cause === 'string' ? cause : typeof cause?.message === 'string' ? cause.message : error?.message;
  return String(text ?? 'failed').slice(0, MAX_MESSAGE);
}

// Node names file-level results after the file, sometimes absolute and sometimes relative to the
// working directory, which is the project.
const isTheFile = (name: string, file: string | undefined) => file !== undefined && path.resolve(name) === file;

export default async function* tzfuzzReporter(source: AsyncIterable<ReporterEvent>): AsyncGenerator<string> {
  // Per file: the names of the suites and tests that are open at each nesting level.
  const open = new Map<string, string[]>();
  // Per file: the end of what it wrote to stderr, to explain a file that failed to load.
  const stderr = new Map<string, string>();
  const tests: RawResult[] = [];
  const record = (file: string, suites: string[], title: string, kind: ResultKind, status: TestStatus, message?: string) =>
    tests.push({ file, name: [...suites, title].join(' '), suites, title, kind, status, ...(message === undefined ? {} : { message }) });

  for await (const { type, data } of source) {
    // Node labels one file both ways: test:stderr relative to the project, the others absolute.
    const file = data.file === undefined ? '' : path.resolve(data.file);
    if (type === 'test:stderr') {
      stderr.set(file, ((stderr.get(file) ?? '') + (data.message ?? '')).slice(-MAX_MESSAGE));
      continue;
    }
    if (type === 'test:start') {
      const stack = open.get(file) ?? [];
      stack.length = data.nesting;
      stack.push(data.name);
      open.set(file, stack);
      continue;
    }
    if (type !== 'test:pass' && type !== 'test:fail') continue;

    const ancestors = (open.get(file) ?? []).slice(0, data.nesting);
    const error = data.details?.error;

    // A hook failed. Record it on its own: after an `after` hook fails, every test still passes.
    if (error?.failureType === 'hookFailed') {
      const atFileLevel = data.details?.type === undefined && isTheFile(data.name, data.file);
      if (atFileLevel) record(file, [], '(file hook)', 'hook', 'failed', messageOf(error));
      else record(file, [...ancestors, data.name], '(hook)', 'hook', 'failed', messageOf(error));
      continue;
    }
    // Suites pass or fail because of their tests, which are recorded themselves.
    if (data.details?.type !== 'test') continue;

    const status = data.skip || data.todo ? 'skipped' : type === 'test:pass' ? 'passed' : 'failed';
    // A file that fails to load is reported as one test named after the file. So is a file where
    // nothing matched a name filter, which passes and means nothing, so only failures are kept.
    if (data.nesting === 0 && isTheFile(data.name, data.file)) {
      if (status === 'failed') record(file, [], '(file)', 'file', 'failed', messageOf(error));
      continue;
    }
    record(file, ancestors, data.name, 'test', status, status === 'failed' ? messageOf(error) : undefined);
  }

  // A file that failed to load: Node's message is generic, the real error went to its stderr.
  for (const result of tests) {
    const written = stderr.get(result.file)?.trim();
    if (result.kind === 'file' && result.message === GENERIC_FILE_FAILURE && written) result.message = written;
  }
  yield JSON.stringify({ tests });
}
