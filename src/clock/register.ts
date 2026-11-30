// Loaded with `node --import` (usually through NODE_OPTIONS, so worker processes get it
// too) before any test code runs. Installs the fake clock if TZFUZZ_NOW is set.
import { clockFromEnv } from './env.js';
import { installClock } from './index.js';

const options = clockFromEnv(process.env);
if (options) installClock(options);
