import path from 'node:path';

export type TestStatus = 'passed' | 'failed' | 'skipped';

/** One test result as an adapter reads it from a runner, before it gets an id. */
export interface RawResult {
  /** Absolute, or relative to the project. */
  file: string;
  /** The full name: suite names and the test name, joined by spaces. */
  name: string;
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

/** How to start a run: arguments for process.execPath, and variables from the test script. */
export interface CommandSpec {
  args: string[];
  /** For example `{ TZ: 'UTC' }` from a script like `TZ=UTC node --test`. */
  env: Record<string, string>;
}

/** Hides the differences between test runners. */
export interface Adapter {
  name: string;
  /** Whether this adapter can run the project in `dir`. */
  detect(dir: string): boolean;
  /** Throws if the project's test script can't be run this way: that's a setup problem, not a test result. */
  command(options: { dir: string; resultsFile: string }): CommandSpec;
  /** Throws if the results file is missing or unreadable. */
  parse(resultsFile: string, dir: string): RawResult[];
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
