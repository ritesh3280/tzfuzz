// Re-runs of single tests: names full of regex characters, a repeated name, and a name that
// also appears in b.test.js.
import { describe, it, test, beforeAll } from 'vitest';

let setUp = false;
describe('labs (2026) [eu]', () => {
  beforeAll(() => {
    setUp = true;
  });
  it('parses 2026-03-10 at 00:00 *exactly*? $5 + tax.', () => {
    if (!setUp) throw new Error('the suite hook did not run');
  });
});

test('same name', () => {});
test('same name', () => {
  throw new Error('the second one fails');
});
