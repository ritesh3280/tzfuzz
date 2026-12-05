import { readFileSync, writeFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { applySite } from '/tzfuzz/eval/operators.mjs';
import { readJsonl } from '/tzfuzz/eval/shared.mjs';

const corpus = JSON.parse(readFileSync('/tzfuzz/eval/corpus.json', 'utf8'));
const P = "globalThis.process.getBuiltinModule('fs').appendFileSync('/tmp/hit','x')";
const probeFor = ({ operator, original }) => {
  if (operator.includes('getter')) return original.replace('()', `(${P})`);
  if (operator === 'time-zone-option-dropped') return `, [(${P},'timeZone')]: timeZone `;
  if (operator === 'iso-slice-for-local-date') return null;
  return `(${P}, ${original})`;
};
const suite = (dir, zone) => {
  const run = spawnSync('npx', ['vitest', 'run'], { cwd: dir, encoding: 'utf8', timeout: 300000, env: { ...process.env, TZ: zone, CI: '1' } });
  const text = (run.stdout + run.stderr).replace(/\u001b\[[0-9;]*m/g, '');
  return { code: run.status, summary: text.split('\n').filter((line) => /^\s+Tests\s/.test(line)).join(' ').trim() };
};

for (const name of ['date-light', 'openstatus-status-page', 'hourmint']) {
  const entry = corpus.repos.find((repo) => repo.name === name);
  const dir = path.join('/work', name, entry.subdir);
  const mutants = JSON.parse(readFileSync(`/data/mutants/${name}.json`, 'utf8')).mutants;
  const rows = readJsonl(`/data/results/${name}.jsonl`).filter((row) => row.mutant !== 'control');
  for (const id of [...new Set(rows.map((row) => row.mutant))]) {
    const mutant = mutants.find((candidate) => candidate.id === id);
    const caught = rows.some((row) => row.mutant === id && row.killed);
    const file = path.join(dir, mutant.file);
    const original = readFileSync(file, 'utf8');
    if (original.slice(mutant.start, mutant.end) !== mutant.original) throw new Error(`${id}: source differs`);
    try {
      if (caught) {
        writeFileSync(file, applySite(original, mutant));
        for (const zone of ['America/New_York', 'UTC', 'America/Los_Angeles', 'Asia/Kolkata', 'Asia/Tokyo', 'Pacific/Auckland']) {
          console.log('CAUGHT', id, zone, JSON.stringify(suite(dir, zone)));
        }
      } else {
        const probe = probeFor(mutant);
        rmSync('/tmp/hit', { force: true });
        writeFileSync(file, original.slice(0, mutant.start) + probe + original.slice(mutant.end));
        const result = suite(dir, 'America/New_York');
        console.log('MISSED', id, mutant.operator, `${mutant.file}:${mutant.line}`, 'hits=' + (existsSync('/tmp/hit') ? statSync('/tmp/hit').size : 0), 'code=' + result.code, result.summary);
      }
    } finally {
      writeFileSync(file, original);
    }
  }
}
