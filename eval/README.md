# Time-bug mutation evaluation

Question: of the timezone and date bugs that the normal test run lets through, how many does tzfuzz catch, compared with a developer running a hand-made matrix?

## Method

1. Take real projects whose tests are fast and pass, and that do not pin `TZ` in test setup.
2. Inject one time bug at a time into non-test source (a mutant).
3. Run the plain test suite first, with `TZ=America/New_York` and the real clock. A mutant it fails is a bug the developer would see: it is counted and set aside.
4. Run every method on the mutants that survive.

A method catches a mutant if a test fails that did not fail on the unmutated code under that same method, and the failure happens again when that configuration is re-run (up to three configurations are tried). tzfuzz's own confirmation plays that role for tzfuzz; a zone in which every run crashes also counts, as tzfuzz reports it.

| method | suite runs per mutant (before confirmations) | what runs |
| --- | --- | --- |
| `plain` | 1 | `TZ=America/New_York`, real time (the screen) |
| `utc` | 1 | `TZ=UTC` |
| `matrix5` | 5 | UTC, Los Angeles, Kolkata, Tokyo, Auckland, real time |
| `matrix24` | 24 | 24 fixed zones, real time |
| `faketime24` | 24 | 24 hand-chosen zone and local-time pairs under libfaketime: late evening and just after midnight, month and year ends, leap day, the days around DST changes |
| `tzfuzz-quick` | 24 scenarios plus baselines, clock control, confirmations | `--preset quick --no-shrink` |
| `tzfuzz-standard` | 87 scenarios plus the same | `--preset standard --no-shrink` |

The zone lists and the 24 pairs are in `shared.mjs`. All methods run two suites at a time. The baselines go through tzfuzz's runner adapter (`runScenario` with no scenario, see `one-run.mjs`), so per-test results are read the same way for every method. Every method has an unmutated control (the matrices run theirs twice), which gives its false positives.

## Operators

`operators.mjs`: textual, AST-free, one site per mutant, non-test source only. "I" marks instant-dependent operators, whose bug typically shows only at some moments.

| id | I | change |
| --- | --- | --- |
| getter-local-to-utc | | `.getMonth()`, `.getDate()`, `.getDay()`, `.getHours()`, `.getMinutes()` become UTC getters |
| year-getter-local-to-utc | I | `.getFullYear()` becomes `.getUTCFullYear()` |
| getter-utc-to-local | | UTC getters become local ones |
| day-arithmetic-as-24h | I | `setDate(getDate() + n)`, `new Date(y, m, getDate() + n)`, date-fns `addDays`/`subDays`, dayjs `add(n, 'day')`, luxon `plus({ days })` become fixed multiples of 24 hours |
| month-add-without-clamp | I | date-fns `addMonths`/`subMonths` become an overflowing `setMonth`; a hand-written `setDate(0)` overflow clamp is removed |
| constructor-local-to-utc / -utc-to-local | | `new Date(y, m, d)` and `new Date(Date.UTC(y, m, d))` swapped |
| date-only-string-to-local / local-string-to-utc | | `T00:00:00` added to a date-only string; `Z` added to a zone-less one |
| timezone-offset-negated / -zero | | `getTimezoneOffset()` times -1 or 0 |
| time-zone-option-dropped | | the `timeZone` property removed in files using `Intl` or `toLocale*` formatting |
| day-boundary-in-utc | I | `setHours(0,0,0,0)` or end of day becomes `setUTCHours`; date-fns `startOfDay`/`endOfDay` and luxon `startOf('day')` go through UTC |
| iso-slice-for-local-date | I | a local date formatter (template, `toLocaleDateString('en-CA')`, date-fns, dayjs, luxon) yields the UTC date |

Tests: `operators.test.mjs` checks exact output text; `behavior.test.mjs` runs mutants in plain Node under chosen zones and checks they change behaviour there.

## Corpus

`corpus.json` pins each repo to a commit and lists the excluded ones with reasons. Selection: at least about 10 injection sites in non-test source, no global `TZ` pin, a Vitest or node:test suite. Two requirements can only be checked by running, which `qualify` does: the plain suite takes under 10 s and passes, and tests load the files that have sites (checked by making each file throw on load). Repos that fail `qualify` must be removed and listed under `excluded`.

## Run

On Linux, in Docker, from the repo root. `faketime` comes from the image.

```sh
docker build -f eval/Dockerfile --build-arg TZFUZZ_COMMIT=$(git rev-parse HEAD) -t tzfuzz-mutants .
mkdir -p eval/results
run() { docker run --rm --init -v tzfuzz-mutants-work:/work -v "$PWD/eval/results:/tzfuzz/eval/results" -v "$PWD/eval/mutants:/tzfuzz/eval/mutants" tzfuzz-mutants "$@" --work /work; }
run prepare
run sites
run qualify
run screen
run run
docker run --rm -v "$PWD/eval/results:/tzfuzz/eval/results" --entrypoint node tzfuzz-mutants eval/report.mjs eval/results eval/results/RESULTS.md
```

Every step takes `--repos a,b`. `screen` and `run` append JSON lines and skip what is already there, so repeating a command resumes it. A source file left mutated by an interrupted run is restored with git at the next start. `--limit n` caps mutants (`screen`) or survivors per repo (`run`, default `survivorsPerRepo`). `--methods` selects methods; outside Linux leave out `faketime24`.

Without Docker: `npm ci && npm run build`, then `node eval/run.mjs <step>`; unit tests: `node --test "eval/*.test.mjs"`.

After the run, `report.mjs` writes `review-queue.json`: 10 mutants no method caught and 10 caught ones, sampled with the corpus seed. Review them by hand outside tzfuzz and record `eval/survivor-review.json` (`[{ "mutant", "verdict": "equivalent" | "untested" | "missed", "why" }]`) and `eval/hand-verification.json` (`[{ "mutant", "check", "result" }]`), then run the report again.
