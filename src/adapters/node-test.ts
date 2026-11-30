import { readFileSync } from 'node:fs';
import { parseScript, readTestScript } from './script.js';
import type { Adapter, CommandSpec, RawResult } from './types.js';

const REPORTER_URL = new URL('./node-test-reporter.js', import.meta.url).href;

// Removed from the project's flags. Each [flag, whether it can take its value as the next word].
const REMOVED_FLAGS: [string, boolean][] = [
  ['--test-reporter', true], // tzfuzz's reporter replaces the project's
  ['--test-reporter-destination', true],
  ['--watch', false], // would never exit
  ['--watch-path', true],
  ['--watch-preserve-output', false],
  ['--test-update-snapshots', false], // would write snapshot files into the project
  ['--experimental-test-coverage', false], // slow, and only adds output
  ['--test-shard', true], // runs only part of the suite
];

function withoutRemovedFlags(args: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const removed = REMOVED_FLAGS.find(([flag]) => args[i] === flag || args[i].startsWith(`${flag}=`));
    if (!removed) {
      kept.push(args[i]);
      continue;
    }
    const [flag, takesValue] = removed;
    if (takesValue && args[i] === flag) i++; // its value is the next word
  }
  return kept;
}

const isNode = (command: string) => /(^|[\\/])node(\.exe)?$/.test(command);

/**
 * The command for a node:test script. tzfuzz's reporter flags go first: Node only reads options
 * that come before the first test pattern, so this never needs to tell flags from patterns.
 */
export function nodeTestCommand(script: string, resultsFile: string): CommandSpec {
  const { env, command, args } = parseScript(script);
  if (!isNode(command) || !args.includes('--test')) {
    throw new Error(`tzfuzz: the test script isn't "node … --test …": ${JSON.stringify(script)}`);
  }
  return {
    args: [`--test-reporter=${REPORTER_URL}`, `--test-reporter-destination=${resultsFile}`, ...withoutRemovedFlags(args)],
    env,
  };
}

export const nodeTestAdapter: Adapter = {
  name: 'node:test',

  detect(dir) {
    try {
      nodeTestCommand(readTestScript(dir), 'results.json');
      return true;
    } catch {
      return false;
    }
  },

  command({ dir, resultsFile }) {
    return nodeTestCommand(readTestScript(dir), resultsFile);
  },

  parse(resultsFile) {
    const parsed = JSON.parse(readFileSync(resultsFile, 'utf8')) as { tests?: unknown };
    if (!Array.isArray(parsed.tests)) throw new Error(`tzfuzz: ${resultsFile} has no "tests" list`);
    return parsed.tests as RawResult[];
  },
};
