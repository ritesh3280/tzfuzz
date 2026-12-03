# Time-bug mutation evaluation

Question: if a real project has a timezone bug in its source, how often does tzfuzz catch it, compared with the usual approaches?

Method: take real public projects whose tests pass cleanly, inject one realistic time bug at a time into the non-test source (a mutant), and see which methods make a previously passing test fail.

## What is compared

A mutant is killed by a method if at least one test that passed on the unmutated code under that method's own configuration fails on the mutant.

| method | what runs |
| --- | --- |
| tzfuzz quick | `tzfuzz <project> --preset quick --no-shrink` (24 scenarios) |
| tzfuzz standard | `tzfuzz <project> --preset standard --no-shrink` (87 scenarios) |
| plain run | the test suite once, in the machine's zone |
| TZ=UTC | the suite once with `TZ=UTC` |
| 5-zone matrix | the suite with `TZ` set to UTC, America/Los_Angeles, Asia/Kolkata, Asia/Tokyo and Pacific/Auckland, real time |
| 5-zone matrix at 2 fake instants | the same zones at 2026-01-15 12:00 UTC and 2026-03-08 23:30 UTC, using libfaketime (only when `FAKETIME_LIB` points at it; skipped otherwise) |

The plain methods run through tzfuzz's own runner with no scenario (`runScenario(dir, adapter, null)`), so they read per-test results the same way tzfuzz does (Vitest `--pool=forks`, `CI=1`, no retries). An unmutated control run goes through every method first; tests that already fail in the control are never counted as kills, and the control's failures are the method's false positives.

`--no-shrink` skips tzfuzz's window search. It does not change which tests are reported as confirmed failures.

## Mutation operators

`operators.mjs`, textual and AST-free, each mutant changes one site in one non-test source file:

| id | family | change |
| --- | --- | --- |
| getter-local-to-utc | a | `.getHours()` and the other local getters become the UTC getter |
| getter-utc-to-local | a | the reverse |
| day-arithmetic-as-24h | b | `d.setDate(d.getDate() + n)` becomes `d.setTime(d.getTime() + (n) * 86400000)` |
| constructor-local-to-utc | c | `new Date(y, m, d, ...)` becomes `new Date(Date.UTC(y, m, d, ...))` |
| constructor-utc-to-local | c | the reverse |
| date-only-string-to-local | d | `new Date('2026-03-08')` becomes `new Date('2026-03-08T00:00:00')` |
| local-string-to-utc | d | `new Date('2026-03-08T10:00:00')` gets a `Z` |
| timezone-offset-negated | e | `getTimezoneOffset()` is multiplied by -1 |
| timezone-offset-zero | e | `getTimezoneOffset()` is multiplied by 0 |
| time-zone-option-dropped | f | the `timeZone` property is removed from options in files that use `Intl.DateTimeFormat` or `toLocale*String` |
| day-boundary-in-utc | g | `setHours(0, 0, 0, 0)` and `setHours(23, 59, 59, 999)` become `setUTCHours` |
| iso-slice-for-local-date | h | a local `${y}-${m}-${d}` template or `toLocaleDateString('en-CA')` becomes `toISOString().slice(0, 10)` |

Comments are masked before matching. Test files, `node_modules`, build output, fixtures and mocks are skipped.

Sampling: all sites in a repo are collected, shuffled per operator with a fixed seed (`corpus.json` seed XOR a hash of the repo name), and dealt round-robin across operators until the cap (25). This keeps rare operators in the sample; it also means per-operator counts are not proportional to how common each pattern is. The number of sites found per operator is in `mutants/<repo>.json` and in RESULTS.md.

A mutant is invalid, and excluded from every denominator, if under `TZ=UTC` it only adds failures whose message is a `TypeError`, `ReferenceError` or `SyntaxError` (for example a UTC getter called on an object that is not a `Date`).

## Reproduce

Needs Node 22.12 or later, git, and for pnpm repos network access to run `npx pnpm@<version>`. From the tzfuzz repo root, at the commit recorded in `RESULTS.md`:

```sh
npm ci && npm run build
node --test eval/*.test.mjs
node eval/run.mjs prepare --work /path/to/work
node eval/run.mjs sites --work /path/to/work
node eval/run.mjs run --work /path/to/work --results eval/results/full
node eval/report.mjs eval/results/full eval/RESULTS.md
```

Options for `run.mjs`: `--repos a,b` (default all), `--limit n` (first n mutants per repo), `--methods plain,zone,faketime,tzfuzz-quick,tzfuzz-standard`. `run` appends one JSON line per mutant and method to `<results>/<repo>.jsonl` and skips any row already there, so an interrupted run resumes by running the same command again. Moving to another machine means copying the `--results` folder and pointing `--work` at a fresh work directory; `prepare` clones each repo at its pinned commit in `corpus.json` and installs it.

For the fake-instant methods on Linux: `FAKETIME_LIB=/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1 node eval/run.mjs run ...`.

Hardware used for the pilot: an 8 GB laptop, two test processes at a time. `memory_pressure` before big runs.

## Files

- `corpus.json`: repos pinned to commit SHAs, subfolder, test script override.
- `operators.mjs`, `operators.test.mjs`: the operators and a node:test test for each.
- `run.mjs`: prepare, sample mutants, run methods.
- `shared.mjs`, `shared.test.mjs`: kill rule, Wilson interval, McNemar test.
- `report.mjs`: writes `RESULTS.md` from the JSONL rows.
- `mutants/`: the sampled mutants and site counts per repo.
- `results/`: JSONL rows per mutant and method.
- `survivor-review.json`: hand review of sampled survivors.
- `work/`: clones and installs (git-ignored).
