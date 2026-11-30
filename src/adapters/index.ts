import { nodeTestAdapter } from './node-test.js';
import { readTestScript } from './script.js';
import type { Adapter } from './types.js';
import { vitestAdapter } from './vitest.js';

export const ADAPTERS: readonly Adapter[] = [vitestAdapter, nodeTestAdapter];

/** The adapter for the project in `dir`, from its test script. Throws if none (or more than one) fits. */
export function detectAdapter(dir: string): Adapter {
  const script = readTestScript(dir);
  const fits = ADAPTERS.filter((adapter) => adapter.detect(dir));
  if (fits.length === 1) return fits[0];
  if (fits.length === 0) {
    throw new Error(
      `tzfuzz: can't tell how to run the tests in ${dir}. The test script ${JSON.stringify(script)} ` +
        `should be a plain "vitest …" or "node … --test …" command.`,
    );
  }
  throw new Error(`tzfuzz: the test script ${JSON.stringify(script)} fits more than one runner: ${fits.map((a) => a.name).join(', ')}`);
}
