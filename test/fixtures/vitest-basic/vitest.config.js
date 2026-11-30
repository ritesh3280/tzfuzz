import { defineConfig } from 'vitest/config';

// Settings that would corrupt a sweep, on purpose. tzfuzz must override every one:
// - vmThreads: its vm contexts have their own Date, so the fake clock only reaches the tests when
//   tzfuzz forces the forks pool. The Tokyo failure only appears if it does.
// - retry: a failing test reruns, and on a ticking clock a retry can pass and hide the bug.
// - bail: stops after the first failure and leaves the rest "pending".
export default defineConfig({
  test: { pool: 'vmThreads', retry: 2, bail: 1, include: ['test/**/*.test.js'] },
});
