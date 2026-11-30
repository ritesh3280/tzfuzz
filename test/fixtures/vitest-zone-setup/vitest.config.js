import { defineConfig } from 'vitest/config';

// Pins the zone in a setup file, inside each worker, after tzfuzz's register has loaded.
export default defineConfig({ test: { setupFiles: ['./setup.js'] } });
