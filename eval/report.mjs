import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPERATORS } from './operators.mjs';
import { HOME_ZONE, METHOD_LABELS, METHOD_NAMES, mcnemarExactP, readJsonl, rowKey, seededRandom, shuffled, wilson } from './shared.mjs';

const REVIEW_SAMPLE = 10;

const evalDir = path.dirname(fileURLToPath(import.meta.url));
const resultsDirectory = path.resolve(process.argv[2] ?? path.join(evalDir, 'results'));
const outputFile = path.resolve(process.argv[3] ?? path.join(evalDir, 'RESULTS.md'));
const corpus = JSON.parse(readFileSync(path.join(evalDir, 'corpus.json'), 'utf8'));
const readOptional = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback);

const repos = corpus.repos
  .map((entry) => {
    const screenRows = readJsonl(path.join(resultsDirectory, `${entry.name}.screen.jsonl`));
    const rows = readJsonl(path.join(resultsDirectory, `${entry.name}.jsonl`));
    return {
      ...entry,
      sites: readOptional(path.join(evalDir, 'mutants', `${entry.name}.json`), { mutants: [], testFilesPinningZone: [], siteCounts: {} }),
      qualification: readOptional(path.join(resultsDirectory, `${entry.name}.qualify.json`), null),
      screened: screenRows.filter((row) => row.mutant !== 'control'),
      screenControl: screenRows.find((row) => row.mutant === 'control'),
      byKey: new Map(rows.map((row) => [rowKey(row), row])),
      rows,
    };
  })
  .filter((repo) => repo.screened.length > 0);

const methods = METHOD_NAMES.filter((name) => repos.some((repo) => repo.rows.some((row) => row.method === name && row.mutant !== 'control')));

const survivors = repos.flatMap((repo) =>
  [...new Set(repo.rows.filter((row) => row.mutant !== 'control').map((row) => row.mutant))].map((id) => {
    const mutant = repo.sites.mutants.find((candidate) => candidate.id === id);
    const verdicts = Object.fromEntries(methods.map((name) => [name, repo.byKey.get(`${id}|${name}`)]));
    return { ...mutant, repo: repo.name, kind: repo.kind, verdicts };
  }),
);
const complete = survivors.filter((mutant) => methods.every((name) => mutant.verdicts[name]));
const killedBy = (mutant, name) => mutant.verdicts[name].killed === true;
const detectable = complete.filter((mutant) => methods.some((name) => killedBy(mutant, name)));
const undetected = complete.filter((mutant) => !detectable.includes(mutant));

const percent = (value) => (Number.isFinite(value) ? `${(100 * value).toFixed(1)}%` : '-');
const interval = (successes, total) => {
  if (total === 0) return '-';
  const { low, high } = wilson(successes, total);
  return `${percent(low)} to ${percent(high)}`;
};
const rate = (group, name) => {
  const killed = group.filter((mutant) => killedBy(mutant, name)).length;
  return [`${killed}/${group.length}`, percent(killed / group.length), interval(killed, group.length)];
};
const table = (header, body) =>
  [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...body.map((line) => `| ${line.join(' | ')} |`)].join('\n');

const lines = [];
const add = (...text) => lines.push(...text, '');

const runInformation = readJsonl(path.join(resultsDirectory, 'run-information.jsonl'));
add('# tzfuzz time-bug mutation evaluation: results');
if (runInformation.length > 0) {
  const { tzfuzzCommit, node, tzdata, platform } = runInformation.at(-1);
  add(`tzfuzz commit \`${tzfuzzCommit}\`, Node ${node}, tzdata ${tzdata}, ${platform}. The plain run and tzfuzz's baseline use \`TZ=${HOME_ZONE}\`.`);
}

add('## From injection sites to the mutants compared');
add('A mutant the plain test run already fails is a bug the developer would see; it is counted here and left out of the comparison. Sites in files no test loads are left out too.');
add(
  table(
    ['repo', 'kind', 'sites', 'in loaded files', 'screened', 'caught by the plain run', 'flaky', 'survive the plain run', 'compared'],
    repos.map((repo) => {
      const caught = repo.screened.filter((row) => row.killed).length;
      const flaky = repo.screened.filter((row) => row.flaky).length;
      return [
        repo.name,
        repo.kind,
        String(repo.sites.mutants.length),
        String(repo.qualification?.exercisedSites ?? '-'),
        String(repo.screened.length),
        `${caught} (${percent(caught / repo.screened.length)})`,
        String(flaky),
        String(repo.screened.length - caught - flaky),
        String(complete.filter((mutant) => mutant.repo === repo.name).length),
      ];
    }),
  ),
);

add('## Primary result: bugs that survive the plain test run');
add(
  `${complete.length} mutants survive the plain run and have a verdict from every method. ${detectable.length} were caught by at least one method; ` +
    `${undetected.length} were caught by none.`,
);
add(
  table(
    ['method', 'caught / survivors', 'recall', 'Wilson 95%', 'caught / detectable', 'recall', 'Wilson 95%'],
    methods.map((name) => [METHOD_LABELS[name], ...rate(complete, name), ...rate(detectable, name)]),
  ),
);

add('## Paired comparisons');
add('McNemar counts per mutant, exact two-sided binomial test on the discordant pairs. No correction for multiple comparisons.');
add(
  table(
    ['tzfuzz', 'baseline', 'both', 'only tzfuzz', 'only baseline', 'neither', 'p'],
    methods
      .filter((name) => name.startsWith('tzfuzz'))
      .flatMap((tool) =>
        methods
          .filter((name) => !name.startsWith('tzfuzz'))
          .map((baseline) => {
            const count = (first, second) => complete.filter((mutant) => killedBy(mutant, tool) === first && killedBy(mutant, baseline) === second).length;
            return [METHOD_LABELS[tool], METHOD_LABELS[baseline], count(true, true), count(true, false), count(false, true), count(false, false), mcnemarExactP(count(true, false), count(false, true)).toFixed(4)];
          }),
      ),
  ),
);

const breakdown = (title, groups) => {
  add(title);
  add(
    table(
      ['group', 'mutants', ...methods.map((name) => METHOD_LABELS[name]), 'caught by none'],
      groups
        .filter(([, group]) => group.length > 0)
        .map(([label, group]) => [
          label,
          group.length,
          ...methods.map((name) => group.filter((mutant) => killedBy(mutant, name)).length),
          group.filter((mutant) => undetected.includes(mutant)).length,
        ]),
    ),
  );
};
const instantDependent = new Set(OPERATORS.filter((operator) => operator.instantDependent).map((operator) => operator.id));
breakdown('## Instant-dependent and zone-only operators', [
  ['instant-dependent', complete.filter((mutant) => instantDependent.has(mutant.operator))],
  ['zone-only', complete.filter((mutant) => !instantDependent.has(mutant.operator))],
]);
breakdown('## Per operator', OPERATORS.map(({ id }) => [id, complete.filter((mutant) => mutant.operator === id)]));
breakdown('## Per repo', repos.map((repo) => [repo.name, complete.filter((mutant) => mutant.repo === repo.name)]));
breakdown('## Library and product-style code', ['library', 'product'].map((kind) => [kind, complete.filter((mutant) => mutant.kind === kind)]));

add('## Cost');
add('Test suite runs and wall-clock time per mutant, two runs at a time for every method, including each method\'s confirmation reruns (tzfuzz: its own baselines, clock control and confirmations).');
add(
  table(
    ['method', 'suite runs per mutant', 'seconds per mutant', 'control suite runs per repo'],
    methods.map((name) => {
      const mean = (field) => complete.reduce((sum, mutant) => sum + (mutant.verdicts[name][field] ?? 0), 0) / complete.length;
      const controls = repos.map((repo) => repo.byKey.get(`control|${name}`)?.suiteRuns ?? 0);
      return [METHOD_LABELS[name], mean('suiteRuns').toFixed(1), (mean('wallMs') / 1000).toFixed(1), (controls.reduce((sum, runs) => sum + runs, 0) / repos.length).toFixed(1)];
    }),
  ),
);

add('## False positives on unmutated code');
add('Failures each method reports with no mutation (zone or instant configuration and test counted separately; tzfuzz: confirmed new failures, then low-confidence ones). These never count as catches.');
add(
  table(
    ['repo', 'plain', ...methods.map((name) => METHOD_LABELS[name])],
    repos.map((repo) => [
      repo.name,
      repo.screenControl?.failed.length ?? '-',
      ...methods.map((name) => {
        const control = repo.byKey.get(`control|${name}`);
        if (!control) return '-';
        return name.startsWith('tzfuzz') ? `${control.failed.length} (+${control.lowConfidence?.length ?? 0} low)` : control.failed.length;
      }),
    ]),
  ),
);

add('## Runs that did not behave');
add(
  table(
    ['method', 'mutants with a crashed or timed-out run', 'refused by tzfuzz', 'new failures that did not reproduce'],
    methods.map((name) => [
      METHOD_LABELS[name],
      complete.filter((mutant) => mutant.verdicts[name].errors?.length).length,
      complete.filter((mutant) => mutant.verdicts[name].status === 'refused').length,
      complete.filter((mutant) => mutant.verdicts[name].flaky).length,
    ]),
  ),
);

const sample = (group) => shuffled(group, seededRandom(corpus.seed)).slice(0, REVIEW_SAMPLE);
const describe = ({ id, file, line, operator, original, replacement }) => ({ mutant: id, operator, site: `${file}:${line}`, original, replacement });
writeFileSync(
  path.join(resultsDirectory, 'review-queue.json'),
  `${JSON.stringify({ caughtByNone: sample(undetected).map(describe), caught: sample(detectable).map(describe) }, null, 2)}\n`,
);

const reviewSection = (title, file, header, toRow) => {
  const reviews = readOptional(path.join(evalDir, file), null);
  add(title);
  if (!reviews) add(`Not done yet. Review the sample in \`review-queue.json\` and record it in \`eval/${file}\`.`);
  else add(table(header, reviews.map(toRow)));
  return reviews;
};
const survivorReviews = reviewSection('## Hand review of mutants caught by nothing', 'survivor-review.json', ['mutant', 'verdict', 'why'], (review) => [review.mutant, review.verdict, review.why]);
if (survivorReviews) {
  const equivalent = survivorReviews.filter((review) => review.verdict === 'equivalent').length;
  add(`${equivalent} of ${survivorReviews.length} sampled were equivalent (${interval(equivalent, survivorReviews.length)}).`);
}
reviewSection('## Hand verification of caught mutants, outside tzfuzz', 'hand-verification.json', ['mutant', 'check', 'result'], (check) => [check.mutant, check.check, check.result]);

add('## Threats to validity');
add(
  [
    '- Operator realism: textual, hand-chosen operators. They model common time bugs, not their real frequency, and round-robin sampling gives rare operators more weight than they would have.',
    '- "Instant-dependent" is a property of the operator, not of each site: a site applied to a fixed test date does not depend on when the test runs.',
    '- Test coverage ceiling: reruns can only catch what some test asserts. Sites in unloaded files are excluded, but loading a file is not the same as testing a line.',
    '- Corpus selection: only fast suites that pass cleanly, do not pin TZ and have local-date code. Results may not carry over to other projects.',
    '- The 24 chosen zone and instant pairs were written by someone who knows tzfuzz. They were fixed before any mutant was run against them.',
    '- Mutants in one repo are not independent, so Wilson intervals and McNemar p-values are optimistic.',
    '- Baselines run through tzfuzz\'s own test runner adapter (Vitest `--pool=forks`, `CI=1`) so that results are comparable per test.',
    '- One home zone for the plain run. A developer in another zone would catch a different set of bugs before shipping.',
  ].join('\n'),
);

writeFileSync(outputFile, `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`);
console.log(`wrote ${outputFile}`);
