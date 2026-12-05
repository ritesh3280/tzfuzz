# tzfuzz time-bug mutation evaluation: results

tzfuzz commit `275963a69d0a63d1891bb314d8d602e1c56913b8`, Node v24.23.0, tzdata 2026e, linux arm64. The plain run and tzfuzz's baseline use `TZ=America/New_York`.

## From injection sites to the mutants compared

A mutant the plain test run already fails is a bug the developer would see; it is counted here and left out of the comparison. Sites in files no test loads are left out too.

| repo | kind | sites | in loaded files | screened | caught by the plain run | flaky | survive the plain run | compared |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| date-light | library | 94 | 94 | 94 | 22 (23.4%) | 0 | 72 | 15 |
| croner | library | 49 | 49 | 8 | 8 (100.0%) | 0 | 0 | 0 |
| openstatus-status-page | product | 40 | 35 | 35 | 15 (42.9%) | 0 | 20 | 15 |
| hourmint | product | 36 | 36 | 36 | 3 (8.3%) | 0 | 33 | 15 |

## Primary result: bugs that survive the plain test run

45 mutants survive the plain run and have a verdict from every method. 5 were caught by at least one method; 40 were caught by none.

| method | caught / survivors | recall | Wilson 95% | caught / detectable | recall | Wilson 95% |
| --- | --- | --- | --- | --- | --- | --- |
| TZ=UTC | 0/45 | 0.0% | 0.0% to 7.9% | 0/5 | 0.0% | 0.0% to 43.4% |
| 5-zone matrix, real time | 5/45 | 11.1% | 4.8% to 23.5% | 5/5 | 100.0% | 56.6% to 100.0% |
| 24-zone matrix, real time | 5/45 | 11.1% | 4.8% to 23.5% | 5/5 | 100.0% | 56.6% to 100.0% |
| 24 chosen zone and instant pairs (libfaketime) | 5/45 | 11.1% | 4.8% to 23.5% | 5/5 | 100.0% | 56.6% to 100.0% |
| tzfuzz quick | 5/45 | 11.1% | 4.8% to 23.5% | 5/5 | 100.0% | 56.6% to 100.0% |
| tzfuzz standard | 5/45 | 11.1% | 4.8% to 23.5% | 5/5 | 100.0% | 56.6% to 100.0% |

## Paired comparisons

McNemar counts per mutant, exact two-sided binomial test on the discordant pairs. No correction for multiple comparisons.

| tzfuzz | baseline | both | only tzfuzz | only baseline | neither | p |
| --- | --- | --- | --- | --- | --- | --- |
| tzfuzz quick | TZ=UTC | 0 | 5 | 0 | 40 | 0.0625 |
| tzfuzz quick | 5-zone matrix, real time | 5 | 0 | 0 | 40 | 1.0000 |
| tzfuzz quick | 24-zone matrix, real time | 5 | 0 | 0 | 40 | 1.0000 |
| tzfuzz quick | 24 chosen zone and instant pairs (libfaketime) | 5 | 0 | 0 | 40 | 1.0000 |
| tzfuzz standard | TZ=UTC | 0 | 5 | 0 | 40 | 0.0625 |
| tzfuzz standard | 5-zone matrix, real time | 5 | 0 | 0 | 40 | 1.0000 |
| tzfuzz standard | 24-zone matrix, real time | 5 | 0 | 0 | 40 | 1.0000 |
| tzfuzz standard | 24 chosen zone and instant pairs (libfaketime) | 5 | 0 | 0 | 40 | 1.0000 |

## Instant-dependent and zone-only operators

| group | mutants | TZ=UTC | 5-zone matrix, real time | 24-zone matrix, real time | 24 chosen zone and instant pairs (libfaketime) | tzfuzz quick | tzfuzz standard | caught by none |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| instant-dependent | 23 | 0 | 2 | 2 | 2 | 2 | 2 | 21 |
| zone-only | 22 | 0 | 3 | 3 | 3 | 3 | 3 | 19 |

## Per operator

| group | mutants | TZ=UTC | 5-zone matrix, real time | 24-zone matrix, real time | 24 chosen zone and instant pairs (libfaketime) | tzfuzz quick | tzfuzz standard | caught by none |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| getter-local-to-utc | 16 | 0 | 3 | 3 | 3 | 3 | 3 | 13 |
| year-getter-local-to-utc | 17 | 0 | 1 | 1 | 1 | 1 | 1 | 16 |
| day-arithmetic-as-24h | 5 | 0 | 0 | 0 | 0 | 0 | 0 | 5 |
| constructor-local-to-utc | 4 | 0 | 0 | 0 | 0 | 0 | 0 | 4 |
| time-zone-option-dropped | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 2 |
| iso-slice-for-local-date | 1 | 0 | 1 | 1 | 1 | 1 | 1 | 0 |

## Per repo

| group | mutants | TZ=UTC | 5-zone matrix, real time | 24-zone matrix, real time | 24 chosen zone and instant pairs (libfaketime) | tzfuzz quick | tzfuzz standard | caught by none |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| date-light | 15 | 0 | 4 | 4 | 4 | 4 | 4 | 11 |
| openstatus-status-page | 15 | 0 | 0 | 0 | 0 | 0 | 0 | 15 |
| hourmint | 15 | 0 | 1 | 1 | 1 | 1 | 1 | 14 |

## Library and product-style code

| group | mutants | TZ=UTC | 5-zone matrix, real time | 24-zone matrix, real time | 24 chosen zone and instant pairs (libfaketime) | tzfuzz quick | tzfuzz standard | caught by none |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| library | 15 | 0 | 4 | 4 | 4 | 4 | 4 | 11 |
| product | 30 | 0 | 1 | 1 | 1 | 1 | 1 | 29 |

## Cost

Test suite runs and wall-clock time per mutant, two runs at a time for every method, including each method's confirmation reruns (tzfuzz: its own baselines, clock control and confirmations).

| method | suite runs per mutant | seconds per mutant | control suite runs per repo |
| --- | --- | --- | --- |
| TZ=UTC | 1.0 | 2.2 | 1.5 |
| 5-zone matrix, real time | 5.1 | 10.5 | 7.5 |
| 24-zone matrix, real time | 24.1 | 53.0 | 36.0 |
| 24 chosen zone and instant pairs (libfaketime) | 24.1 | 55.2 | 36.0 |
| tzfuzz quick | 27.4 | 61.3 | 20.3 |
| tzfuzz standard | 91.4 | 214.7 | 68.3 |

## False positives on unmutated code

Failures each method reports with no mutation (zone or instant configuration and test counted separately; tzfuzz: confirmed new failures, then low-confidence ones). These never count as catches.

| repo | plain | TZ=UTC | 5-zone matrix, real time | 24-zone matrix, real time | 24 chosen zone and instant pairs (libfaketime) | tzfuzz quick | tzfuzz standard |
| --- | --- | --- | --- | --- | --- | --- | --- |
| date-light | 0 | 0 | 0 | 0 | 0 | 0 (+0 low) | 0 (+0 low) |
| croner | 0 | - | - | - | - | - | - |
| openstatus-status-page | 0 | 0 | 0 | 0 | 0 | 0 (+0 low) | 0 (+0 low) |
| hourmint | 0 | 0 | 0 | 0 | 0 | 0 (+0 low) | 0 (+0 low) |

## Runs that did not behave

| method | mutants with a crashed or timed-out run | refused by tzfuzz | new failures that did not reproduce |
| --- | --- | --- | --- |
| TZ=UTC | 0 | 0 | 0 |
| 5-zone matrix, real time | 0 | 0 | 0 |
| 24-zone matrix, real time | 0 | 0 | 0 |
| 24 chosen zone and instant pairs (libfaketime) | 1 | 0 | 1 |
| tzfuzz quick | 0 | 0 | 0 |
| tzfuzz standard | 0 | 0 | 0 |

## Hand checks

Every mutant was checked, not a sample. Script: `hand-check.mjs`; output: `hand-check.log`. Both use plain `vitest run`, without tzfuzz.

- The 5 caught mutants all pass in New York, UTC and Los Angeles and fail in Kolkata, Tokyo and Auckland. One run with `TZ=Asia/Tokyo` would have caught all 5. This was noticed after the run and was not one of the planned methods.
- For the 40 caught by nothing, a probe recorded whether the tests execute the changed line: 8 are never executed, 32 are executed and no test fails.
- A text search found 4 of the 64 test files in these projects reading the current time (`new Date()` or `Date.now()`), and none setting a fake one.

## Threats to validity

- Operator realism: textual, hand-chosen operators. They model common time bugs, not their real frequency, and round-robin sampling gives rare operators more weight than they would have.
- "Instant-dependent" is a property of the operator, not of each site: a site applied to a fixed test date does not depend on when the test runs.
- Test coverage ceiling: reruns can only catch what some test asserts. Sites in unloaded files are excluded, but loading a file is not the same as testing a line.
- Corpus selection: only fast suites that pass cleanly, do not pin TZ and have local-date code. Results may not carry over to other projects.
- The 24 chosen zone and instant pairs were written by someone who knows tzfuzz. They were fixed before any mutant was run against them.
- Mutants in one repo are not independent, so Wilson intervals and McNemar p-values are optimistic.
- Baselines run through tzfuzz's own test runner adapter (Vitest `--pool=forks`, `CI=1`) so that results are comparable per test.
- One home zone for the plain run. A developer in another zone would catch a different set of bugs before shipping.

