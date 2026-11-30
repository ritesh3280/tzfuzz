import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** The project's `scripts.test` from package.json. Throws if there isn't one. */
export function readTestScript(dir: string): string {
  const file = path.join(dir, 'package.json');
  if (!existsSync(file)) throw new Error(`tzfuzz: no package.json in ${dir}`);
  const script = JSON.parse(readFileSync(file, 'utf8'))?.scripts?.test;
  if (typeof script !== 'string') throw new Error(`tzfuzz: ${file} has no "test" script`);
  return script;
}

/** A package.json test script, split the way a shell would split a simple command. */
export interface ParsedScript {
  /** Leading `NAME=value` words, for example `{ TZ: 'UTC' }` from `TZ=UTC node --test`. */
  env: Record<string, string>;
  /** The program, for example `node` or `vitest`. */
  command: string;
  args: string[];
}

// Characters that only mean something to a real shell. tzfuzz runs commands without a shell,
// so a script that needs one can't be run faithfully.
const SHELL_ONLY = new Set([';', '&', '|', '<', '>', '`', '(', ')']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

function unsupported(script: string, why: string): Error {
  return new Error(
    `tzfuzz: can't run the test script ${JSON.stringify(script)} without a shell (${why}). ` +
      `Use a plain command like "node --test" or "vitest run".`,
  );
}

/** Splits into words: quotes group, a backslash escapes outside single quotes. */
function words(script: string): string[] {
  const found: string[] = [];
  let word = '';
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < script.length; i++) {
    const c = script[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '$' || c === '`') throw unsupported(script, `"${c}" inside double quotes`);
      else if (c === '\\' && i + 1 < script.length) word += script[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === '\\' && i + 1 < script.length) {
      word += script[++i];
      inWord = true;
    } else if (/\s/.test(c)) {
      if (c === '\n') throw unsupported(script, 'more than one line');
      if (inWord) found.push(word);
      word = '';
      inWord = false;
    } else if (SHELL_ONLY.has(c) || c === '$' || (c === '#' && !inWord)) {
      throw unsupported(script, `"${c}"`);
    } else {
      word += c;
      inWord = true;
    }
  }
  if (quote) throw unsupported(script, 'an unclosed quote');
  if (inWord) found.push(word);
  return found;
}

/**
 * Parses a test script such as `TZ=UTC node --test "test/*.test.js"` or `cross-env TZ=UTC vitest run`.
 * Throws for anything that needs a real shell: `&&`, `||`, `;`, pipes, redirects, `$…`, backticks.
 */
export function parseScript(script: string): ParsedScript {
  const all = words(script);
  const env: Record<string, string> = {};
  let i = 0;
  const takeAssignments = () => {
    for (; i < all.length && ASSIGNMENT.test(all[i]); i++) {
      const eq = all[i].indexOf('=');
      env[all[i].slice(0, eq)] = all[i].slice(eq + 1);
    }
  };
  takeAssignments();
  if (all[i] === 'cross-env') {
    i++;
    takeAssignments();
  }
  if (all[i] === 'cross-env-shell') throw unsupported(script, 'cross-env-shell runs a shell');
  if (i >= all.length) throw unsupported(script, 'no command');
  return { env, command: all[i], args: all.slice(i + 1) };
}
