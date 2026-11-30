// A node:test reporter. tzfuzz loads it with --test-reporter and points --test-reporter-destination
// at a results file, which gets one JSON document: { tests: RawResult[] }.
import path from 'node:path';
import type { RawResult } from './types.js';

interface ReporterEvent {
  type: string;
  data: {
    name: string;
    nesting: number;
    file?: string;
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
  const tests: RawResult[] = [];

  for await (const { type, data } of source) {
    const file = data.file ?? '';
    if (type === 'test:start') {
      const stack = open.get(file) ?? [];
      stack.length = data.nesting;
      stack.push(data.name);
      open.set(file, stack);
      continue;
    }
    if (type !== 'test:pass' && type !== 'test:fail') continue;

    const ancestors = (open.get(file) ?? []).slice(0, data.nesting);
    const fullName = [...ancestors, data.name].join(' ');
    const error = data.details?.error;

    // A hook failed. Record it on its own: after an `after` hook fails, every test still passes.
    if (error?.failureType === 'hookFailed') {
      const atFileLevel = data.details?.type === undefined && isTheFile(data.name, data.file);
      tests.push({ file, name: atFileLevel ? '(file hook)' : `${fullName} (hook)`, status: 'failed', message: messageOf(error) });
      continue;
    }
    // Suites pass or fail because of their tests, which are recorded themselves.
    if (data.details?.type !== 'test') continue;

    const status = data.skip || data.todo ? 'skipped' : type === 'test:pass' ? 'passed' : 'failed';
    // A file that fails to load is reported as one test named after the file.
    const name = data.nesting === 0 && isTheFile(data.name, data.file) ? '(file)' : fullName;
    tests.push({ file, name, status, ...(status === 'failed' ? { message: messageOf(error) } : {}) });
  }

  yield JSON.stringify({ tests });
}
