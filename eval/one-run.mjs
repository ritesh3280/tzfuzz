import { detectAdapter, runScenario } from '../dist/index.js';

const [directory, timeoutMs] = process.argv.slice(2);
const run = await runScenario(directory, detectAdapter(directory), null, { timeoutMs: Number(timeoutMs) });
const failed = run.tests.filter((entry) => entry.status === 'failed');
process.stdout.write(
  `\neval-run:${JSON.stringify({
    status: run.status,
    error: run.error?.slice(0, 300),
    total: run.tests.length,
    failed: run.status === 'ok' ? failed.map((entry) => entry.id) : ['(the run crashed or timed out)'],
    messages: failed.slice(0, 3).map((entry) => (entry.message ?? '').slice(0, 200)),
    durationMs: run.durationMs,
  })}\n`,
);
