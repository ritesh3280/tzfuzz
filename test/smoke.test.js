import { test } from 'node:test';

test('built output loads', async () => {
  await import('../dist/index.js');
});
