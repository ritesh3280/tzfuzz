import { test } from 'vitest';

// Fails while loading, before any test is declared.
throw new Error('broken at import');

test('never declared', () => {});
