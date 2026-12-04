# Code map

Where everything is, so a new session doesn't have to rediscover it. Update it when a module is added, removed or changes job.

## How a run flows

```mermaid
flowchart TD
  cli["cli.ts<br/>options, progress, exit codes, report files"] --> detect["adapters/index.ts<br/>detectAdapter"]
  cli --> scen["scenarios.ts<br/>zones + edge instants"]
  cli --> sweep["sweep.ts<br/>2 baselines, clock control, frozen control,<br/>every scenario, confirmations"]
  cli --> shrink["shrink.ts<br/>failing window, zones, repro command"]
  cli --> report["report.ts<br/>terminal, report.md, report.json, grouping text"]
  sweep --> runner["runner.ts<br/>one run: env, spawn, parse, zone-pin reports"]
  shrink --> runner
  runner --> adapters["adapters/<br/>vitest · node-test · pytest"]
  runner -- "NODE_OPTIONS --import" --> register["clock/register.ts"]
  runner -- "PYTHONPATH" --> pyclock["python/clock/sitecustomize.py"]
  register --> env["clock/env.ts<br/>TZFUZZ_NOW, TZFUZZ_TICK, TZ"]
  register --> clock["clock/index.ts<br/>fake Date and Intl"]
  register --> zc["clock/zone-check.ts<br/>project changed TZ?"]
  scen --> tz["tz.ts<br/>offsets, wall time, DST transitions"]
  shrink --> tz
  report --> tz
```

## Modules

| File | Lines | Job | Main exports |
|---|---|---|---|
| `src/cli.ts` | 174 | `tzfuzz` command; exit 0 clean, 1 confirmed finding, 2 couldn't check, 130/143 stopped | – |
| `src/index.ts` | 8 | public API | re-exports |
| `src/tz.ts` | 268 | timezone math on `Intl` | `wallTime`, `offsetMinutes`, `toInstant`, `transitions` |
| `src/scenarios.ts` | 370 | which zones and instants to run (quick 24, standard 87, deep 207 in 2026) | `instantsFor`, `buildScenarios`, `Scenario`, `Preset` |
| `src/runner.ts` | 303 | one run under one scenario | `runScenario`, `scenarioEnv`, `controlInstant`, `exitCause` |
| `src/sweep.ts` | 320 | classify tests across all runs | `sweep`, `SweepResult`, `ExclusionReason`, `confirmedGroups`, `pool` |
| `src/shrink.ts` | 349 | narrow a failure to a window and zones | `findWindow`, `findZones`, `reproCommand`, `shrink` |
| `src/report.ts` | 268 | everything the user reads | `terminalSummary`, `reportMarkdown`, `reportJson`, `describeFailure` |
| `src/clock/index.ts` | 143 | fake clock | `installClock` |
| `src/clock/env.ts` | 59 | parse the clock env variables | `clockFromEnv` |
| `src/clock/register.ts` | 34 | preload that installs the clock | – |
| `src/clock/zone-check.ts` | 57 | detect a project setting its own `TZ` | `zoneCheck`, `effectiveZone` |
| `src/adapters/types.ts` | 78 | adapter contract | `Adapter`, `TestResult`, `CommandSpec` |
| `src/adapters/script.ts` | 95 | parse `package.json` test scripts (no shell features) | `parseScript` |
| `src/adapters/vitest.ts` | 226 | Vitest 3–5 | `vitestAdapter` |
| `src/adapters/node-test.ts`, `node-test-reporter.ts` | 80, 93 | node:test | `nodeTestAdapter` |
| `src/adapters/pytest.ts` | 70 | pytest | `pytestAdapter`, `pythonFor` |
| `python/clock/sitecustomize.py` | 189 | Python fake clock | – |
| `python/results/tzfuzz_pytest.py` | 63 | pytest results plugin | – |

## Tests

`test/<module>.test.js` run against built `dist/` (`npm test` builds first). Fixtures in `test/fixtures/` are small projects, named `node-*`, `vitest-*`, `pytest-*` after the runner. `test/python-env.js` creates a venv for the Python tests (needs `python3` and network once). `test/demo.test.js` runs the CLI on `examples/demo/`.

Check every change under several zones (3 at a time):

```sh
npm run build && parallel -j 3 --tag 'TZ={} node --test "test/*.test.js" 2>&1 | grep "ℹ fail"' ::: Pacific/Chatham America/St_Johns Asia/Kathmandu Asia/Tokyo Pacific/Kiritimati UTC
```

## Other folders

| Path | What |
|---|---|
| `examples/demo/` | Vitest + TypeScript project with three planted bugs, used in the README |
| `scripts/realworld/` | batch runs on third-party repos in Docker: `Dockerfile`, `run-one.sh` (inside the container), `run-all.sh` (host), `repos*.tsv` (`repo, test script, setup command, subfolder`). `run-all.sh` skips a repo that already has a `status` file |
| `eval/` | on branch `eval/time-mutants` only: mutation evaluation harness; read `eval/STATUS.md` |
| `context/` | gitignored: private notes, results and plans |

## Things that bite

- `dist/` is gitignored; the tests and the `tzfuzz` bin use it, so build first.
- tzfuzz runs the test runner directly: npm hooks such as `pretest` don't run.
- A full standard run is about 90 runs of the whole suite.
- Vitest browser mode and the `vm` pools don't receive the fake clock.
