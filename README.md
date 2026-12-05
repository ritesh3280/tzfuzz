# tzfuzz

Find timezone and DST bugs your tests already know about, but never run into.

tzfuzz reruns your project's existing Vitest, node:test or pytest suite under about 90 generated scenarios: just after midnight in Tokyo, late evening in Los Angeles, the millisecond before New York's clocks jump forward, New Year in Kiritimati, and so on. It reports the tests that pass normally but fail in some scenario, and for each one it finds the exact failing time window, the zones it fails in, and a command that reproduces it.

```sh
npx tzfuzz
```

Run it in the folder that holds your `package.json`, or your pytest configuration for a Python project. It needs Node 22.12 or later, and either a `test` script that runs `vitest` or `node --test`, or pytest (see [Python](#python-pytest)). Nothing to install in your project and no code changes.

## What it finds

[`examples/demo`](examples/demo) is a tiny "lab scheduler" with three bugs that hide from ordinary tests. Its test script is `TZ=UTC vitest run`, a common way to make tests "deterministic", and all three tests pass that way at any hour, on any machine:

```ts
export function isLabClosedToday(holidays: string[]): boolean {
  const today = new Date().toISOString().slice(0, 10);
  return holidays.includes(today);
}

export function tomorrow(from: Date = new Date()): Date {
  return new Date(from.getTime() + 24 * 60 * 60 * 1000);
}

export function dueDay(isoDate: string): number {
  return new Date(isoDate).getDate();
}
```

`toISOString()` gives the UTC date, not the local one; adding 24 hours misses on days that are 23 or 25 hours long; and a date-only string like `"2026-03-10"` is read as UTC midnight.

`npx tzfuzz` on it (standard preset, about a minute; report paths shortened):

```text
tzfuzz: 3 tests compared across 87 scenarios in 51.7 s: 3 new failures
  ✖ test/schedule.test.ts > lab schedule is closed on a holiday
    fails 2026-06-15 17:00–24:00 local in America/Los_Angeles (2026-06-16 00:00–07:00 UTC), 7 h; fails in every zone behind UTC (5 of 17)
  ✖ test/schedule.test.ts > lab schedule reads the due day from a date
    fails at every time checked; fails in every zone behind UTC (5 of 17)
  ✖ test/schedule.test.ts > lab schedule tomorrow is the same time tomorrow
    fails 2026-03-07 02:00 – 2026-03-08 03:00 local in America/New_York (2026-03-07 07:00 – 2026-03-08 07:00 UTC), 24 h; fails at the clock change in every zone that has one (9 of 9)
Reports: .tzfuzz/report.md, .tzfuzz/report.json
```

How to read it:

- **"Is closed on a holiday"** fails in Los Angeles from 17:00 to midnight, when the UTC date is already tomorrow, and in every zone behind UTC at that time of day. The same bug fails in every zone *ahead* of UTC just after midnight: `report.md` lists every scenario it failed in, including `Asia/Tokyo@early` and `Asia/Shanghai@early`. The one-line summary describes the first scenario it confirmed.
- **"Reads the due day"** fails at every time checked, but only in zones behind UTC: a *zone-only* bug.
- **"Tomorrow"** fails for the 24 hours before New York's clocks jump forward, and in every zone with DST at its own clock change.

The `--preset quick` run (24 scenarios, about 25 s) finds only the first two: it has no DST scenarios. That's what the standard preset's clock-change scenarios are for.

## How it works

1. **Baseline, twice.** Your tests run normally, twice. Anything that fails, flickers between the two runs or is skipped is left out of the comparison, with the reason recorded.
2. **Clock control.** One more run with tzfuzz's fake clock installed, in your own zone, around midday on an ordinary day (halfway between local and UTC noon, so both dates agree everywhere). A test that fails here breaks because of the fake clock, not because of a zone, so it's left out too. A test that fails in your baseline but passes here is probably failing because of the current time, so it's still compared, and marked "also failing right now". The scenarios 1 ms before a change or midnight freeze the clock, since a ticking one would cross the boundary before the test reads it. So a second control run freezes the clock too, and a test that fails there (one that waits and expects time to pass, say) is left out of the frozen scenarios but still compared in all the others.
3. **Scenarios.** Each scenario sets `TZ` and installs a fake clock at one instant through `NODE_OPTIONS=--import`, so `new Date()`, `Date.now()` and `Intl` formatting all see that time. The standard preset (87 scenarios in 2026) covers, in 17 zones from UTC−11 to UTC+14 including the half- and quarter-hour ones:
   - local 00:30, 12:00 and 23:30 on an ordinary day, in every zone
   - the evening before, 1 ms before, and the moment of each clock change, in New York, London, Sydney and Lord Howe (30-minute DST)
   - month end, year end, New Year and a leap day, in the zones furthest from UTC

   `--preset deep` (207 scenarios) adds every zone's clock changes and calendar edges, plus midnight and 1 ms before midnight. `--preset quick` (24) is the daily times only.
4. **Confirmation.** Each new failure is re-run on its own in the same scenario (up to three scenarios per test). Still failing: *confirmed*. Passing alone: *didn't reproduce alone*, kept but marked low confidence, since it may depend on another test.
5. **Shrinking.** For each confirmed failure (up to 10), tzfuzz searches outwards from the failing instant in hours and then days until the test passes, then bisects each edge to the minute. It runs the test at the same kind of moment in all 17 zones, and builds a repro command for the earliest failing minute. Up to 60 runs or 5 minutes per failure.

tzfuzz runs your test runner directly, not through `npm test`, so npm steps like `pretest` don't run: build first if your tests need it. Every run gets `CI=1`, so nothing writes snapshots into your project.

## Usage

```text
tzfuzz [dir] [--preset quick|standard|deep] [--zones a,b] [--runner node|vitest|pytest]
       [--python path] [--concurrency n] [--year y] [--no-shrink]
```

| Option | Default | |
| --- | --- | --- |
| `dir` | `.` | the project folder |
| `--preset` | `standard` | how many scenarios (see above) |
| `--zones` | | only these IANA zones, for example `Asia/Tokyo,America/New_York` |
| `--runner` | detected from the `test` script or pytest configuration | `node`, `vitest` or `pytest` |
| `--python` | `.venv/bin/python`, then `venv/bin/python`, then `python3` | the Python that has your project and pytest installed |
| `--concurrency` | `2` | runs at a time |
| `--year` | the current year | the year scenarios are built for |
| `--no-shrink` | | find failures, skip the windows, zones and repros |

Exit codes: **0** no new failures, **1** at least one confirmed new failure, or a zone in which every run crashes, **2** tzfuzz couldn't check (a usage error, no supported test script, your tests don't run normally, or nothing could be compared). Low-confidence failures alone exit 0, so a flaky test doesn't fail CI.

### Python (pytest)

```sh
npx tzfuzz path/to/project --python path/to/project/.venv/bin/python
```

A folder is a pytest project when it has `pytest.ini`, `conftest.py`, or a pytest section in `pyproject.toml`, `setup.cfg` or `tox.ini`. tzfuzz runs `python -m pytest` there with your own configuration, and adds:

- **the fake clock,** through a `sitecustomize.py` that tzfuzz puts first on `PYTHONPATH` in each scenario. It fakes `time.time()`, `time.time_ns()`, `time.localtime()`, `gmtime()`, `ctime()`, `asctime()` and `strftime()` without a time argument, `datetime.now()`, `utcnow()`, `today()` and `date.today()`. A `sitecustomize` of your own still runs after it.
- **a small results plugin,** `-p no:cacheprovider -p no:randomly`, `--continue-on-collection-errors` and `--maxfail=0`. Retries from pytest-rerunfailures are turned off, so they can't hide a failure. Nothing is written into your project: no `.pytest_cache`, no `__pycache__`, and a coverage data file goes to a temporary folder.

A project that changes `TZ` and calls `time.tzset()` (in a conftest or a fixture) is detected like on Node. Repro commands start your Python with the same `PYTHONPATH` and a single node id.

## Reports

Each run writes two files into `<dir>/.tzfuzz/` (add it to `.gitignore`):

- **`report.md`**, ready to paste into an issue: each failure with its window, the zones as a table, the failure message, every scenario it failed in with its confidence, and the repro command. Also the low-confidence failures, the tests left out and why, and tests that fail in your setup but passed in some scenarios (those depend on the zone or time too).
- **`report.json`**, the same data for scripts, with the tzfuzz, Node and tz database versions.

The demo's repro for the DST bug, in a project with tzfuzz installed, runs only that test at the earliest failing minute:

```sh
cd /path/to/project && TZ=America/New_York CI=1 TZFUZZ_NOW=2026-03-07T02:00:00-05:00 NODE_OPTIONS='--import tzfuzz/register' node node_modules/vitest/vitest.mjs run --pool=forks --coverage.enabled=false --retry=0 --bail=0 --sequence.shuffle=false --no-cache --no-fsModuleCache -t '^lab schedule(?: | > )tomorrow is the same time tomorrow$' test/schedule.test.ts
```

Without tzfuzz in your project, `--import` points at the register file by its full path instead.

Look for that test's own result in the output: other broken tests or hooks in your suite can make the command exit non-zero on their own.

## In CI

```yaml
name: timezones
on: [pull_request]
jobs:
  tzfuzz:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npx tzfuzz --preset quick
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: tzfuzz-report
          path: .tzfuzz/
```

## Limits

- **Only what your tests check.** tzfuzz changes the zone and the current time, not the dates written into your tests. A test that only ever uses 15 June never tries 31 December.
- **It runs your whole suite about 90 times** on the standard preset (about 25 on quick), so it suits suites that finish in seconds. There's no resume: a stopped run reports nothing.
- **Tests that share a database file or other state on disk** can disturb each other when runs overlap; use `--concurrency 1`.
- **Vitest, node:test and pytest only,** with a plain `vitest …` or `node … --test …` test script for Node. Vitest browser mode isn't supported.
- **Python code that reads the system clock in C isn't faked:** `pandas.Timestamp.now()`, `numpy.datetime64('now')`, and `datetime` objects that C extensions create, such as database drivers' results, which are real `datetime` instances: `isinstance` works on them, but `type(x) is datetime` doesn't. Zone scenarios still apply to all of it, because `TZ` is real. Python started with `-S`, `-I` or `-E` skips `sitecustomize` and gets no fake clock.
- **Python's tz database is the system's** (`/usr/share/zoneinfo`, or the `tzdata` package), not Node's, so a Python project can see slightly different rules from Node on the same machine.
- **Results depend on Node's tz database** (`process.versions.tz`). A zone whose rules changed recently can behave differently on another Node version; `report.json` records the one used.
- **One window per failure.** A bug that fails in more than one pattern (like the holiday check above) is summarized by the first confirmed scenario; the others are in `report.md`. The window search assumes the failing stretch is continuous.
- **Repro commands are for POSIX shells.** Developed on macOS; the test suite also passes on Linux (Node 24, Python 3.11). Windows isn't supported.
- **Vitest's `vmThreads` and `vmForks` pools** don't share the fake clock, so tzfuzz runs Vitest with `--pool=forks`.
- **A project that sets `TZ` itself** (in a config or setup file) only gets clock scenarios, not zone ones; tzfuzz detects this and says so.

## License

MIT
