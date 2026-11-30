import { describe, it, afterAll } from 'vitest';

// The test passes and only the hook fails. Vitest's report doesn't list hook errors per test.
describe('cleanup', () => {
  afterAll(() => {
    throw new Error('teardown broke');
  });
  it('tidies up', () => {});
});
