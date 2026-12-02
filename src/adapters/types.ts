import path from 'node:path';

export type TestStatus = 'passed' | 'failed' | 'skipped';

/**
 * What a result is. 'test': a real test. 'hook': a hook that failed (its tests may all have
 * passed). 'file': a file that failed to load. Only a 'test' can be re-run on its own.
 */
export type ResultKind = 'test' | 'hook' | 'file';

/** One test result as an adapter reads it from a runner, before it gets an id. */
export interface RawResult {
  /** Absolute, or relative to the project. */
  file: string;
  /** The full name: suite names and the title, joined by spaces. */
  name: string;
  /** The enclosing suites' names, outermost first. */
  suites: string[];
  title: string;
  kind: ResultKind;
  status: TestStatus;
  message?: string;
}

export interface TestResult extends RawResult {
  /** Relative to the project, with `/` separators. */
  file: string;
  /**
   * `${file} > ${name}`, plus ` #2`, ` #3`, … for a name repeated in one file, in run order.
   * The same id in two runs means the same test.
   */
  id: string;
}

/** How to start a run: a program (this Node when unset), its arguments, and variables from the test script. */
export interface CommandSpec {
  program?: string;
  args: string[];
  /** For example `{ TZ: 'UTC' }` from a script like `TZ=UTC node --test`. */
  env: Record<string, string>;
}

/** Hides the differences between test runners. */
export interface Adapter {
  name: string;
  /** Whether this adapter can run the project in `dir`. */
  detect(dir: string): boolean;
  /**
   * Throws if the project's test script can't be run this way: that's a setup problem, not a test
   * result. With `only`, narrows the run to that result as far as the runner allows.
   */
  command(options: { dir: string; resultsFile?: string; only?: TestResult }): CommandSpec;
  /** Throws if the results file is missing or unreadable. */
  parse(resultsFile: string, dir: string): RawResult[];
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * An anchored name filter that matches exactly this test. Vitest's -t joins suite and test names
 * with " " in versions 3 and 4 and " > " in 5 (its JSON fullName uses " " either way), so the
 * pieces are joined with a group that matches both. node:test joins them with " ".
 */
export function namePattern(result: Pick<RawResult, 'suites' | 'title'>): string {
  return `^${[...result.suites, result.title].map(escapeRegExp).join('(?: | > )')}$`;
}

/** Makes file paths relative to the project and gives every result its id. */
export function finishResults(raw: RawResult[], dir: string): TestResult[] {
  const seen = new Map<string, number>();
  return raw.map((result) => {
    const file = path.relative(dir, path.resolve(dir, result.file)).split(path.sep).join('/');
    const base = `${file} > ${result.name}`;
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    return { ...result, file, id: occurrence === 1 ? base : `${base} #${occurrence}` };
  });
}
