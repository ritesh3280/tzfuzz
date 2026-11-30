import { test } from 'node:test';
import { zone } from './state.js';

// Crashes while loading, only in Tokyo: a "(file)" new failure there.
if (zone() === 'Asia/Tokyo') throw new Error('crashes at import in Tokyo');

test('loads fine elsewhere', () => {});
