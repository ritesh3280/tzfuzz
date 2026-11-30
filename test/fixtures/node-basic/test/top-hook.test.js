import { test, after } from 'node:test';

// A file-level hook that fails. The test passes, so only the hook's own result shows the problem.
after(() => {
  throw new Error('file-level teardown broke');
});

test('passes anyway', () => {});
