import { defineConfig } from 'vitest/config';

// Pins the zone through Vitest's config: workers start with TZ=UTC.
export default defineConfig({ test: { env: { TZ: 'UTC' } } });
