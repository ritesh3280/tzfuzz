import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { METHODS, indexRows, killOfMethod, mcnemarExactP, readJsonl, wilson } from './shared.mjs';

const evalDir = path.dirname(fileURLToPath(import.meta.url));
const resultsDirectory = path.resolve(process.argv[2] ?? path.join(evalDir, 'results', 'full'));
const outputFile = path.resolve(process.argv[3] ?? path.join(evalDir, 'RESULTS.md'));
const corpus = JSON.parse(readFileSync(path.join(evalDir, 'corpus.json'), 'utf8'));
const reviewFile = path.join(evalDir, 'survivor-review.json');

const rows = readdirSync(resultsDirectory)
  .filter((name) => name.endsWith('.jsonl'))
  .flatMap((name) => readJsonl(path.join(resultsDirectory, name)));
const byKey = indexRows(rows);
const repoNames = [...new Set(rows.map((row) => row.repo))].sort();
const kindOf = (repo) => corpus.repos.find((entry) => entry.name === repo)?.kind ?? 'unknown';

const mutants = repoNames.flatMap((repo) => {
  const file = path.join(evalDir, 'mutants', `${repo}.json`);
  const known = JSON.parse(readFileSync(file, 'utf8')).mutants;
  return known.filter((mutant) => byKey.has(`${repo}|${mutant.id}|plain`) || byKey.has(`${repo}|${mutant.id}|screen`));
});

const isInvalid = (mutant) => byKey.get(`${mutant.repo}|${mutant.id}|screen`)?.invalid === true;
const validMutants = mutants.filter((mutant) => !isInvalid(mutant));
const invalidMutants = mutants.filter(isInvalid);

const presentMethods = Object.keys(METHODS).filter((name) =>
  validMutants.some((mutant) => killOfMethod(name, mutant.repo, mutant.id, byKey) !== null),
);
const naiveMethods = presentMethods.filter((name) => !name.startsWith('tzfuzz'));

const verdicts = new Map();
for (const mutant of validMutants) {
  for (const name of presentMethods) verdicts.set(`${mutant.id}|${name}`, killOfMethod(name, mutant.repo, mutant.id, byKey));
}
const verdictOf = (mutant, name) => verdicts.get(`${mutant.id}|${name}`);
const killedBy = (mutant, name) => verdictOf(mutant, name)?.killed === true;

const evaluable = (name) => validMutants.filter((mutant) => verdictOf(mutant, name) !== null);
const killedByAny = validMutants.filter((mutant) => presentMethods.some((name) => killedBy(mutant, name)));
const survivors = validMutants.filter((mutant) => !killedByAny.includes(mutant));

const percent = (value) => `${(100 * value).toFixed(1)}%`;
const interval = (successes, total) => {
  const { low, high } = wilson(successes, total);
  return `${percent(low)} to ${percent(high)}`;
};
const table = (header, body) =>
  [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...body.map((line) => `| ${line.join(' | ')} |`)].join('\n');

const lines = [];
const add = (...text) => lines.push(...text, '');

add('# tzfuzz time-bug mutation evaluation: results');
add(
  `Generated from \`${path.relative(evalDir, resultsDirectory) || '.'}\`. ${repoNames.length} repos, ${mutants.length} mutants run, ` +
    `${invalidMutants.length} invalid (crashed under TZ=UTC with a type or reference error, so not a time bug), ${validMutants.length} valid.`,
);

const killTableRows = presentMethods.map((name) => {
  const pool = evaluable(name);
  const killed = pool.filter((mutant) => killedBy(mutant, name)).length;
  const killedUnion = pool.filter((mutant) => killedByAny.includes(mutant));
  const killedOfUnion = killedUnion.filter((mutant) => killedBy(mutant, name)).length;
  return [
    METHODS[name].label,
    `${killed}/${pool.length}`,
    percent(killed / pool.length || 0),
    interval(killed, pool.length),
    `${killedOfUnion}/${killedUnion.length}`,
    percent(killedOfUnion / killedUnion.length || 0),
    interval(killedOfUnion, killedUnion.length),
  ];
});

add('## Headline recall');
add(
  `Recall is reported two ways. Over all valid mutants, survivors (killed by no method) count as misses. Over mutants killed by at least one method, ` +
    `it measures how much of the detectable bugs each method finds. ${killedByAny.length} of ${validMutants.length} valid mutants were killed by at least one method; ` +
    `${survivors.length} survived every method.`,
);
add(table(['method', 'killed / valid', 'recall (all valid)', 'Wilson 95%', 'killed / detectable', 'recall (detectable)', 'Wilson 95%'], killTableRows));

const tzfuzzMethods = presentMethods.filter((name) => name.startsWith('tzfuzz'));
const combined = [];
for (const name of tzfuzzMethods) {
  const pool = evaluable(name);
  const killed = pool.filter((mutant) => killedBy(mutant, name) || killedBy(mutant, 'plain')).length;
  combined.push([`plain run, then ${METHODS[name].label}`, `${killed}/${pool.length}`, percent(killed / pool.length || 0), interval(killed, pool.length)]);
}
add('Practical workflow: a developer runs their normal tests first, then tzfuzz. tzfuzz leaves out tests that already fail in the plain run, so the two together catch more than tzfuzz alone.');
add(table(['workflow', 'killed / valid', 'recall', 'Wilson 95%'], combined));

const crashCounts = presentMethods.map((name) => [
  METHODS[name].label,
  String(validMutants.filter((mutant) => verdictOf(mutant, name)?.crashed).length),
  String(validMutants.filter((mutant) => verdictOf(mutant, name)?.refused).length),
]);
add('Mutants a method "killed" only because the run crashed or timed out, and mutants tzfuzz refused to run:');
add(table(['method', 'killed by crash or timeout', 'tzfuzz could not run'], crashCounts));

const best = naiveMethods
  .map((name) => ({ name, killed: evaluable(name).filter((mutant) => killedBy(mutant, name)).length }))
  .sort((first, second) => second.killed - first.killed)[0];
if (best) {
  add('## Paired comparison against the best naive method');
  add(`The best naive method by kill count is **${METHODS[best.name].label}**. Counts are per mutant; McNemar uses the exact two-sided binomial test on the discordant pairs.`);
  const pairRows = tzfuzzMethods.map((name) => {
    const pool = validMutants.filter((mutant) => verdictOf(mutant, name) && verdictOf(mutant, best.name));
    const both = pool.filter((mutant) => killedBy(mutant, name) && killedBy(mutant, best.name)).length;
    const onlyTzfuzz = pool.filter((mutant) => killedBy(mutant, name) && !killedBy(mutant, best.name)).length;
    const onlyNaive = pool.filter((mutant) => !killedBy(mutant, name) && killedBy(mutant, best.name)).length;
    const neither = pool.length - both - onlyTzfuzz - onlyNaive;
    return [METHODS[name].label, String(both), String(onlyTzfuzz), String(onlyNaive), String(neither), mcnemarExactP(onlyTzfuzz, onlyNaive).toFixed(4)];
  });
  add(table(['tzfuzz method', 'both kill', 'only tzfuzz', 'only naive', 'neither', 'p'], pairRows));
}

const escapeTable = (title, explanation, escaped) => {
  add(title);
  add(`${explanation} ${escaped.length} valid mutants qualify.`);
  const escapedRows = presentMethods
    .filter((name) => name !== 'plain')
    .map((name) => {
      const pool = escaped.filter((mutant) => verdictOf(mutant, name));
      const killed = pool.filter((mutant) => killedBy(mutant, name)).length;
      return [METHODS[name].label, `${killed}/${pool.length}`, percent(killed / pool.length || 0), interval(killed, pool.length)];
    });
  add(table(['method', 'killed / escaped', 'recall', 'Wilson 95%'], escapedRows));
};
escapeTable(
  '## Mutants that escape the plain run',
  'A developer who runs the tests normally already sees every other mutant. These are the bugs that would ship, which is what tzfuzz is for.',
  validMutants.filter((mutant) => verdictOf(mutant, 'plain') && !killedBy(mutant, 'plain')),
);
escapeTable(
  '## Mutants that escape both the plain run and TZ=UTC',
  'The same, for a project whose CI runs in UTC.',
  validMutants.filter((mutant) => verdictOf(mutant, 'plain') && verdictOf(mutant, 'utc') && !killedBy(mutant, 'plain') && !killedBy(mutant, 'utc')),
);

add('## Per operator');
const operatorIds = [...new Set(validMutants.map((mutant) => mutant.operator))];
add(
  table(
    ['operator', 'valid', ...presentMethods.map((name) => METHODS[name].label), 'survived all'],
    operatorIds.map((operator) => {
      const group = validMutants.filter((mutant) => mutant.operator === operator);
      return [
        operator,
        String(group.length),
        ...presentMethods.map((name) => `${group.filter((mutant) => killedBy(mutant, name)).length}`),
        String(group.filter((mutant) => survivors.includes(mutant)).length),
      ];
    }),
  ),
);

add('## Per repo');
add(
  table(
    ['repo', 'kind', 'valid', ...presentMethods.map((name) => METHODS[name].label), 'survived all'],
    repoNames.map((repo) => {
      const group = validMutants.filter((mutant) => mutant.repo === repo);
      return [
        repo,
        kindOf(repo),
        String(group.length),
        ...presentMethods.map((name) => `${group.filter((mutant) => killedBy(mutant, name)).length}`),
        String(group.filter((mutant) => survivors.includes(mutant)).length),
      ];
    }),
  ),
);

add('## Sites found per operator and repo');
const siteRows = repoNames.map((repo) => {
  const { siteCounts, totalSites } = JSON.parse(readFileSync(path.join(evalDir, 'mutants', `${repo}.json`), 'utf8'));
  return [repo, String(totalSites), ...operatorIds.map((operator) => String(siteCounts[operator] ?? 0))];
});
add(table(['repo', 'sites', ...operatorIds], siteRows));

add('## Tests that pin the zone');
add('Test and setup files that set `TZ` themselves. In those files no method can vary the zone, so they cap what any zone-based method can find.');
add(
  table(
    ['repo', 'test and setup files', 'files setting TZ'],
    repoNames.map((repo) => {
      const { zonePinning } = JSON.parse(readFileSync(path.join(evalDir, 'mutants', `${repo}.json`), 'utf8'));
      return [repo, String(zonePinning.testAndSetupFiles), `${zonePinning.pinningTz.length}`];
    }),
  ),
);

add('## Runtime');
const runtimeRows = presentMethods.map((name) => {
  const names = METHODS[name].rows;
  const total = validMutants.reduce((sum, mutant) => sum + names.reduce((inner, row) => inner + (byKey.get(`${mutant.repo}|${mutant.id}|${row}`)?.durationMs ?? 0), 0), 0);
  const count = evaluable(name).length;
  return [METHODS[name].label, `${(total / 1000).toFixed(0)} s`, count ? `${(total / count / 1000).toFixed(1)} s` : '-'];
});
add('Wall-clock time spent in each method over the valid mutants (tzfuzz ran two test processes at a time; the plain methods ran one at a time).');
add(table(['method', 'total', 'per mutant'], runtimeRows));

add('## False positives on the unmutated code');
add('Tests that fail with no mutation. For tzfuzz, a confirmed failure on unmutated code is either a real bug in the project or a false positive; low-confidence failures are listed separately.');
const controlRows = repoNames.map((repo) => [
  repo,
  ...presentMethods.map((name) => {
    const controlRowsOfMethod = METHODS[name].rows.map((row) => byKey.get(`${repo}|control|${row}`)).filter(Boolean);
    const failed = controlRowsOfMethod.reduce((sum, row) => sum + row.failed.length, 0);
    const low = controlRowsOfMethod.reduce((sum, row) => sum + (row.lowConfidence?.length ?? 0), 0);
    return name.startsWith('tzfuzz') ? `${failed} (+${low} low)` : String(failed);
  }),
]);
add(table(['repo', ...presentMethods.map((name) => METHODS[name].label)], controlRows));

add('## Survivors');
add(`${survivors.length} valid mutants were killed by no method.`);
if (existsSync(reviewFile)) {
  const reviews = JSON.parse(readFileSync(reviewFile, 'utf8'));
  const counts = reviews.reduce((tally, review) => ({ ...tally, [review.verdict]: (tally[review.verdict] ?? 0) + 1 }), {});
  add(`Hand review of ${reviews.length} sampled survivors: ${Object.entries(counts).map(([verdict, count]) => `${count} ${verdict}`).join(', ')}.`);
  add(table(['mutant', 'site', 'change', 'verdict', 'why'], reviews.map((review) => [review.mutant, review.site, `\`${review.change}\``, review.verdict, review.why])));
} else {
  add('No hand review recorded yet (eval/survivor-review.json).');
}

const handFile = path.join(evalDir, 'hand-verification.json');
if (existsSync(handFile)) {
  add('## Hand verification of killed mutants');
  add('Each check recomputes the mutated expression with plain Node, outside tzfuzz, in a zone where the kill was reported and in one where it was not.');
  const checks = JSON.parse(readFileSync(handFile, 'utf8'));
  add(table(['mutant', 'expression', 'zone where killed', 'original', 'mutated', 'zone not killed', 'original', 'mutated'], checks.map((check) => [check.mutant, `\`${check.expression}\``, check.killedZone, check.killedOriginal, check.killedMutated, check.quietZone, check.quietOriginal, check.quietMutated])));
}

add('## Threats to validity');
add(
  [
    '- Operator realism: the operators are textual and hand-chosen. They model common time bugs but not the distribution of bugs real projects have.',
    '- Test coverage ceiling: a mutant in code the tests do not exercise cannot be killed by any method that only reruns tests. The recall over detectable mutants removes that ceiling; the recall over all valid mutants includes it.',
    '- Corpus selection: repos were picked because they run fast and cleanly under tzfuzz and have local-date logic in their source. That favors tzfuzz-friendly projects.',
    '- Small samples: at most 25 mutants per repo, and mutants in one repo are not independent. Wilson intervals treat mutants as independent, so they are optimistic.',
    '- Plain methods run through tzfuzz\'s own runner (same adapter, Vitest `--pool=forks`, `CI=1`), not through `npm test`, so that per-test results are comparable across methods.',
    '- The naive matrix and the fake-instant matrix use real zones but a hand-picked set of five zones and two instants.',
    '- A test is counted as killed only if it passed on the unmutated code under the same method, so tests that fail without mutation never count.',
  ].join('\n'),
);

writeFileSync(outputFile, `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`);
console.log(`wrote ${outputFile}`);
