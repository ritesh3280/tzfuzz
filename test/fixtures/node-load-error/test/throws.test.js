import { test } from 'node:test';

// Fails while loading, before any test is declared. Node reports it as one test named after the file.
throw new Error('broken at import');

test('never declared', () => {});
