# Evaluation status

Branch `eval/time-mutants`, rebased on `origin/main` (`1edbd78`). Nothing in `src/` or `test/` changed. The evaluation was redesigned; **the redesigned harness has not run a single mutant**. `README.md` describes the method and commands.

## What each file does

- `corpus.json`: pinned repos, excluded repos with reasons, seed, caps.
- `operators.mjs`: 14 textual operators. `operators.test.mjs`, `behavior.test.mjs`: their tests.
- `shared.mjs`, `shared.test.mjs`: method definitions (zone lists, the 24 libfaketime pairs), statistics.
- `run.mjs`: `clone`, `prepare`, `sites`, `qualify`, `screen`, `run`. `one-run.mjs`: one suite run.
- `report.mjs`: results to markdown, plus the hand-review queue.
- `Dockerfile`: node:24 with libfaketime.
- `mutants/`: every injection site found, per repo.

## Sites (counted, nothing run)

| repo | kind | sites |
| --- | --- | --- |
| cron-schedule | library | 19 |
| date-light | library | 94 |
| croner | library | 49 |
| documenso packages/lib | product | 25 |
| openstatus apps/status-page | product | 40 |
| rallly apps/web | product | 48 |
| hourmint | product | 36 |
| event-calendar | product | 27 |
| pi-loop | product | 14 |
| total | | 352 |

By operator: getter-local-to-utc 137, getter-utc-to-local 80, year-getter-local-to-utc 42, time-zone-option-dropped 36, constructor-local-to-utc 15, day-arithmetic-as-24h 14, day-boundary-in-utc 12, constructor-utc-to-local 11, iso-slice-for-local-date 4, month-add-without-clamp 1, and none for the two string-parsing and two getTimezoneOffset operators.

Instant-dependent operators have 73 sites, 42 of them the year getter. Month arithmetic (1) and "today" formatting (4) are rare in this corpus, so no per-operator conclusion will be possible for them.

## Corpus caveats

- Six product-style candidates meet the static criteria, but **speed, passing and test coverage of the site files are unverified** until `qualify` runs. Some may drop out. Weak labels: event-calendar is a calendar scraper, pi-loop is a scheduler extension.
- documenso, openstatus and rallly are monorepos: installs are large and may fail or exceed 10 s.
- croner has no lockfile, so its dependencies are not pinned. Its test script is overridden to `node --import tsx --test test/*.test.ts`. pi-loop is limited to `tests/unit`.
- cron-schedule (2 files), rallly (2) and event-calendar (1) have individual test files that set `TZ`.
- Excluded: see `corpus.json`.

## Verified and not verified

Verified: 37 unit tests pass (operator output text, mutant behaviour under real zones for the instant-dependent date operators, Wilson, McNemar, matrix sizes). `report.mjs` runs on made-up rows. `run.mjs` parses.

Not verified: `clone` is the only step of the new `run.mjs` flow exercised end to end besides `sites`. `prepare`, `qualify`, `screen`, `run`, `one-run.mjs`, the Dockerfile and libfaketime with Node have never run. `run` refuses to start `faketime24` unless Node reports each chosen time under libfaketime. Library-based mutants (date-fns, dayjs, luxon forms) are checked as text only.

## Estimate for the full run

Suite runs, assuming about 125 plain-run survivors are compared (15 per repo at most):

| part | suite runs |
| --- | --- |
| qualify (3 plain runs per repo, one per file with sites) | about 80 |
| screen (352 sites plus confirmations) | about 550 |
| controls, 9 repos | about 2,000 |
| per survivor: utc 1, matrix5 5, matrix24 24, faketime24 24, quick about 28, standard about 92, plus confirmations: about 180 | about 22,500 |
| total | about 25,000 |

At an average of 3 s a run and two at a time: about 10 hours (6 to 20 for suites averaging 2 to 6 s). Without `tzfuzz-standard`: about 13,000 runs, about 5 hours. Separate `--repos` containers can run in parallel if the machine has the cores and memory. The 3 s figure is an assumption from the pilot's small libraries; `qualify` will give real ones.

Plan: build the image on the remote machine, then `prepare`, `sites`, `qualify` (drop repos that fail), `screen` (check that at least 60 mutants survive; raise `survivorsPerRepo` or add repos if not), report those numbers, then `run`.

## Earlier pilot

A partial pilot of the first design is in git history (commit "eval: pilot results, sampled mutants, hand verification and status"). Its results are not comparable with this design and were removed from the tree.

## Problems noticed in tzfuzz

Observed with the earlier version (`8793341`), not re-checked after the rebase:

- On a project with no `node_modules`, tzfuzz used Vitest from a parent folder and reported "0 new failures" for a project that was not installed.
- With many tests already failing in the baseline it still runs the whole sweep on the few that remain.
- A mutant that hangs the suite in some zone made the quick preset exceed 10 minutes; there is no overall time limit.
