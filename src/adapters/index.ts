import { nodeTestAdapter } from './node-test.js';
import { pytestAdapter } from './pytest.js';
import { readTestScript } from './script.js';
import type { Adapter } from './types.js';
import { vitestAdapter } from './vitest.js';

export const ADAPTERS: readonly Adapter[] = [vitestAdapter, nodeTestAdapter, pytestAdapter()];

function scriptOf(dir: string): string | undefined {
  try {
    return readTestScript(dir);
  } catch {
    return undefined;
  }
}

/** The adapter for the project in `dir`, from its test script or pytest configuration. Throws if none (or more than one) fits. */
export function detectAdapter(dir: string): Adapter {
  const fits = ADAPTERS.filter((adapter) => adapter.detect(dir));
  if (fits.length === 1) return fits[0];
  const script = scriptOf(dir);
  const what = script === undefined ? 'It has no package.json test script' : `The test script ${JSON.stringify(script)}`;
  if (fits.length === 0) {
    throw new Error(
      `tzfuzz: can't tell how to run the tests in ${dir}. ${what} should be a plain "vitest …" or "node … --test …" command, ` +
        `or the folder needs a pytest configuration (pytest.ini, conftest.py, or a pytest section in pyproject.toml, setup.cfg or tox.ini).`,
    );
  }
  throw new Error(`tzfuzz: ${dir} fits more than one runner: ${fits.map((a) => a.name).join(', ')}. Choose one with --runner.`);
}
