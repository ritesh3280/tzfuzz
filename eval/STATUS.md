# Evaluation status

Branch `eval/time-mutants`, based on tzfuzz commit `87933419293cb142c4f8bf0487f967bf90b07985`. Nothing in `src/` or `test/` was changed. This is a work in progress: a pilot ran partially and the full run has not started.

## What this is

A mutation-testing evaluation of tzfuzz. Take real projects whose tests pass, inject one realistic time bug at a time into the non-test source (a "mutant"), and see which methods make a previously passing test fail: tzfuzz quick, tzfuzz standard, the plain test run, `TZ=UTC`, a 5-zone matrix (UTC, Los Angeles, Kolkata, Tokyo, Auckland), and the same matrix at 2 fake instants (needs libfaketime; not available on the pilot laptop, so skipped). See `README.md` for the full method and reproduce commands.

## What each file does

- `corpus.json`: repos pinned to commit SHAs (6 kept, 4 excluded with reasons), subfolder, test script override.
- `operators.mjs`: 12 textual mutation operators (families a to h). `operators.test.mjs`: one node:test case or more per operator.
- `run.mjs`: `prepare` (clone at SHA, install), `sites` (find sites, sample up to 25 mutants per repo with a fixed seed, write `mutants/<repo>.json`), `run` (control run, then every mutant through every method; appends one JSON line per mutant and method; resumable; `--work` and `--results` select directories).
- `shared.mjs`, `shared.test.mjs`: kill rule, Wilson interval, exact McNemar test.
- `report.mjs`: turns the JSONL rows into a markdown report (`node eval/report.mjs <results dir> <output file>`).
- `hand-verify.mjs`, `hand-verification.json`: independent check of 3 killed mutants with plain Node.
- `mutants/`: sampled mutants and per-operator site counts for each repo found so far (cron-schedule, date-and-time, jewish-date, qrono, timeago.js).
- `results/pilot/`: the pilot rows and `RESULTS.md` generated from them. `results/discarded/`: qrono rows from an early pilot, kept only as evidence for why qrono was dropped.

## Pilot

Commands (from the repo root, after `npm ci && npm run build`):

```sh
node eval/run.mjs prepare --repos cron-schedule,date-and-time
node eval/run.mjs sites --repos cron-schedule,date-and-time
node eval/run.mjs run --repos cron-schedule,date-and-time --limit 5 --results eval/results/pilot
node eval/report.mjs eval/results/pilot eval/results/pilot/RESULTS.md
```

State: cron-schedule has all 5 mutants. date-and-time has mutants 1 and 2 complete and mutant 3 only through the plain and zone runs (tzfuzz not run); I stopped it on request. Re-running the same `run` command resumes. The pilot is far too small for conclusions; 2 repos, 7 valid mutants.

Numbers from `results/pilot/RESULTS.md` (7 valid mutants, 1 invalid):

| method | killed | 
| --- | --- |
| tzfuzz quick | 2 of 6 evaluated |
| tzfuzz standard | 3 of 5 evaluated |
| plain run | 5 of 7 |
| TZ=UTC | 4 of 7 |
| 5-zone matrix | 6 of 7 |

Mutants that escape the plain run (the ones that would ship): 2; tzfuzz quick, tzfuzz standard and the matrix each killed 1 of them, TZ=UTC 0. Control runs (no mutation): 0 failing tests in every method; tzfuzz standard reported 1 low-confidence failure on cron-schedule.

Why tzfuzz trails the plain run in the headline: most sampled mutants break tests in every zone (the library takes a zone argument, so a getter swap changes behaviour even in UTC). tzfuzz leaves out tests that already fail in its baseline, so those are invisible to it by design. The comparison that matches tzfuzz's purpose is the "escape the plain run" table.

Wall clock on the 8 GB laptop (tzfuzz two processes at a time): cron-schedule control, quick about 22 s, standard about 150 s. Per mutant: quick 20 to 90 s, standard 70 to 160 s, plain methods about 12 s in total for 6 runs on a fast suite. About 4 to 5 minutes per mutant for cron-schedule; date-and-time was similar. A mutant that makes the suite hang costs far more (see below).

## Verified and not yet verified

Verified:
- Operator unit tests (22 tests across `operators.test.mjs` and `shared.test.mjs` pass). Expected strings are hand-written.
- Wilson interval against published values; McNemar against hand-computed binomial tails.
- Three killed mutants hand-checked outside tzfuzz (`hand-verification.json`): `.getMonth()` to `.getUTCMonth()` at 2020-01-31T15:00Z differs in Tokyo (1 vs 0) and not in Los Angeles; `.getUTCFullYear()` to `.getFullYear()` at 2020-01-01T03:00Z differs in Los Angeles (2019 vs 2020) and not in Tokyo; `.getHours()` to `.getUTCHours()` at 12:00Z differs in Tokyo (21 vs 12) and not in UTC. These match which zones killed each mutant in the pilot.

Not yet verified:
- Survivor hand review (10 survivors) not started; the pilot has 1.
- Operators on more sites and repos: only a handful of mutants have been inspected by eye.
- The "invalid mutant" rule (only crash-type failures under UTC) is a heuristic; it flagged 1 of 8.
- Nothing has been run with libfaketime.
- Corpus is incomplete (see next).

## Corpus problems found

- Many date libraries have few local-date sites in `src` once vendored and example folders are excluded: timeago.js 0, jewish-date 5, cron-schedule 19, date-and-time 66, qrono 37. nestjs/schedule 0 and vorsteh-queue 1, so they are dropped. The cap of 25 is therefore only reached by some repos.
- qrono pins `TZ` in its global test setup, so no zone-based method can vary the zone there; dropped. date-and-time pins `TZ` in 20 of its test files; cron-schedule in 2. This caps every zone-based method and is reported in the zone-pinning table.
- Product-style repos (documenso lib, openstatus status-page, karakeep workers) are not yet cloned or installed; they are large monorepos and the 16 GB free disk is a constraint.
- A web search subagent suggested extra candidates, none cloned or checked by me: hexagon/croner (test script `tsx --test`, which tzfuzz may not accept), jackships/spaced-repetition-lite (node --test), AjaneeI/midnight-reminder-pi-extension, ArtemisAI/pi-loop (integration tests run npm install). Others it listed use Intl only.

## Plan and time estimate

1. Prepare documenso lib, openstatus status-page, karakeep workers and 2 or 3 of the extra candidates; run `sites` and drop any with fewer than about 5 sites or TZ pinning everywhere (1 to 2 hours, mostly installs).
2. Decide with Ritesh whether to keep `--preset standard` for every mutant. At about 4 to 5 minutes per mutant on the laptop, 8 to 10 repos at up to 25 mutants (about 150 to 200 mutants) is 10 to 17 hours here; with quick only it is roughly 5 to 6 hours. A remote machine with more cores should be faster; tzfuzz concurrency is fixed at 2 in `run.mjs`.
3. Run on the remote machine with libfaketime (`FAKETIME_LIB`), then `report.mjs`, then the 10-survivor hand review into `survivor-review.json`, then fill in the threats section from the real numbers.

## Problems noticed in tzfuzz itself

- On a project with no `node_modules`, tzfuzz found Vitest in a parent folder of the project (here the tzfuzz repo's own `node_modules`) and reported "91 tests compared, 0 new failures" for a project that was not installed. It should say it used a Vitest from outside the project, or refuse.
- When a mutant already breaks tests in the plain run, tzfuzz drops those tests from its comparison (documented), but it still spends the full scenario sweep (up to about 2.5 minutes in the standard preset) on the remaining tests. A baseline with many failures could stop early or say that the comparison is much narrower.
- A mutant that makes the suite hang in some zone made the quick preset run past 10 minutes (I cut it off at 600 s). The README says 60 s per scenario, so with 24 scenarios this is expected, but there is no overall time limit option.
- `report.json` does not record which scenario a failing test was first seen in at the top level of `failuresByTestId`; callers have to dig into `scenariosInOrder`. Minor.
- While cleaning up I ran `pkill -f dist/cli.js` and `pkill -f vitest`, which are broad and may have killed unrelated tzfuzz or test processes of other sessions on this machine. Not a tzfuzz problem, but it should be known.
