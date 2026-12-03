import { existsSync, readFileSync } from 'node:fs';

export const MATRIX_ZONES = ['UTC', 'America/Los_Angeles', 'Asia/Kolkata', 'Asia/Tokyo', 'Pacific/Auckland'];
export const FAKE_INSTANTS = ['2026-01-15 12:00:00', '2026-03-08 23:30:00'];

export const METHODS = {
  'tzfuzz-quick': { label: 'tzfuzz quick', rows: ['tzfuzz-quick'] },
  'tzfuzz-standard': { label: 'tzfuzz standard', rows: ['tzfuzz-standard'] },
  plain: { label: 'plain run (machine zone)', rows: ['plain'] },
  utc: { label: 'TZ=UTC run', rows: ['zone:UTC'] },
  matrix: { label: '5-zone matrix', rows: MATRIX_ZONES.map((zone) => `zone:${zone}`) },
  faketime: {
    label: '5-zone matrix at 2 fake instants',
    rows: MATRIX_ZONES.flatMap((zone) => FAKE_INSTANTS.map((instant) => `faketime:${zone}@${instant}`)),
  },
};

export function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

export const rowKey = (row) => `${row.repo}|${row.mutant}|${row.method}`;

export function indexRows(rows) {
  return new Map(rows.map((row) => [rowKey(row), row]));
}

export function killOfRow(mutantRow, controlRow) {
  if (!mutantRow || !controlRow || mutantRow.status === 'skipped') return null;
  if (mutantRow.status === 'error') {
    const refused = mutantRow.method.startsWith('tzfuzz');
    return { killed: !refused, crashed: !refused, refused, newFailures: [] };
  }
  const alreadyFailing = new Set(controlRow.failed);
  const newFailures = mutantRow.failed.filter((id) => !alreadyFailing.has(id));
  return { killed: newFailures.length > 0, crashed: false, refused: false, newFailures };
}

export function killOfMethod(methodName, repo, mutant, byKey) {
  const results = METHODS[methodName].rows.map((row) =>
    killOfRow(byKey.get(`${repo}|${mutant}|${row}`), byKey.get(`${repo}|control|${row}`)),
  );
  if (results.some((result) => result === null)) return null;
  return {
    killed: results.some((result) => result.killed),
    crashed: results.some((result) => result.crashed),
    refused: results.some((result) => result.refused),
    newFailures: results.flatMap((result) => result.newFailures),
  };
}

export function wilson(successes, total, z = 1.96) {
  if (total === 0) return { low: 0, high: 0 };
  const proportion = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = proportion + (z * z) / (2 * total);
  const margin = z * Math.sqrt((proportion * (1 - proportion) + (z * z) / (4 * total)) / total);
  return { low: (centre - margin) / denominator, high: (centre + margin) / denominator };
}

function logChoose(n, k) {
  let total = 0;
  for (let index = 1; index <= k; index += 1) total += Math.log((n - k + index) / index);
  return total;
}

export function mcnemarExactP(onlyFirst, onlySecond) {
  const discordant = onlyFirst + onlySecond;
  if (discordant === 0) return 1;
  const smaller = Math.min(onlyFirst, onlySecond);
  let tail = 0;
  for (let index = 0; index <= smaller; index += 1) tail += Math.exp(logChoose(discordant, index) - discordant * Math.LN2);
  return Math.min(1, 2 * tail);
}
