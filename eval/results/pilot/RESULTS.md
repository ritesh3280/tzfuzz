# tzfuzz time-bug mutation evaluation: results

Generated from `results/pilot`. 2 repos, 8 mutants run, 1 invalid (crashed under TZ=UTC with a type or reference error, so not a time bug), 7 valid.

## Headline recall

Recall is reported two ways. Over all valid mutants, survivors (killed by no method) count as misses. Over mutants killed by at least one method, it measures how much of the detectable bugs each method finds. 6 of 7 valid mutants were killed by at least one method; 1 survived every method.

| method | killed / valid | recall (all valid) | Wilson 95% | killed / detectable | recall (detectable) | Wilson 95% |
| --- | --- | --- | --- | --- | --- | --- |
| tzfuzz quick | 2/6 | 33.3% | 9.7% to 70.0% | 2/5 | 40.0% | 11.8% to 76.9% |
| tzfuzz standard | 3/5 | 60.0% | 23.1% to 88.2% | 3/4 | 75.0% | 30.1% to 95.4% |
| plain run (machine zone) | 5/7 | 71.4% | 35.9% to 91.8% | 5/6 | 83.3% | 43.6% to 97.0% |
| TZ=UTC run | 4/7 | 57.1% | 25.0% to 84.2% | 4/6 | 66.7% | 30.0% to 90.3% |
| 5-zone matrix | 6/7 | 85.7% | 48.7% to 97.4% | 6/6 | 100.0% | 61.0% to 100.0% |

Practical workflow: a developer runs their normal tests first, then tzfuzz. tzfuzz leaves out tests that already fail in the plain run, so the two together catch more than tzfuzz alone.

| workflow | killed / valid | recall | Wilson 95% |
| --- | --- | --- | --- |
| plain run, then tzfuzz quick | 5/6 | 83.3% | 43.6% to 97.0% |
| plain run, then tzfuzz standard | 4/5 | 80.0% | 37.6% to 96.4% |

Mutants a method "killed" only because the run crashed or timed out, and mutants tzfuzz refused to run:

| method | killed by crash or timeout | tzfuzz could not run |
| --- | --- | --- |
| tzfuzz quick | 0 | 0 |
| tzfuzz standard | 0 | 0 |
| plain run (machine zone) | 1 | 0 |
| TZ=UTC run | 1 | 0 |
| 5-zone matrix | 1 | 0 |

## Paired comparison against the best naive method

The best naive method by kill count is **5-zone matrix**. Counts are per mutant; McNemar uses the exact two-sided binomial test on the discordant pairs.

| tzfuzz method | both kill | only tzfuzz | only naive | neither | p |
| --- | --- | --- | --- | --- | --- |
| tzfuzz quick | 2 | 0 | 3 | 1 | 0.2500 |
| tzfuzz standard | 3 | 0 | 1 | 1 | 1.0000 |

## Mutants that escape the plain run

A developer who runs the tests normally already sees every other mutant. These are the bugs that would ship, which is what tzfuzz is for. 2 valid mutants qualify.

| method | killed / escaped | recall | Wilson 95% |
| --- | --- | --- | --- |
| tzfuzz quick | 1/2 | 50.0% | 9.5% to 90.5% |
| tzfuzz standard | 1/2 | 50.0% | 9.5% to 90.5% |
| TZ=UTC run | 0/2 | 0.0% | 0.0% to 65.8% |
| 5-zone matrix | 1/2 | 50.0% | 9.5% to 90.5% |

## Mutants that escape both the plain run and TZ=UTC

The same, for a project whose CI runs in UTC. 2 valid mutants qualify.

| method | killed / escaped | recall | Wilson 95% |
| --- | --- | --- | --- |
| tzfuzz quick | 1/2 | 50.0% | 9.5% to 90.5% |
| tzfuzz standard | 1/2 | 50.0% | 9.5% to 90.5% |
| TZ=UTC run | 0/2 | 0.0% | 0.0% to 65.8% |
| 5-zone matrix | 1/2 | 50.0% | 9.5% to 90.5% |

## Per operator

| operator | valid | tzfuzz quick | tzfuzz standard | plain run (machine zone) | TZ=UTC run | 5-zone matrix | survived all |
| --- | --- | --- | --- | --- | --- | --- | --- |
| getter-local-to-utc | 2 | 2 | 2 | 1 | 1 | 2 | 0 |
| getter-utc-to-local | 3 | 0 | 1 | 2 | 1 | 2 | 1 |
| time-zone-option-dropped | 1 | 0 | 0 | 1 | 1 | 1 | 0 |
| day-arithmetic-as-24h | 1 | 0 | 0 | 1 | 1 | 1 | 0 |

## Per repo

| repo | kind | valid | tzfuzz quick | tzfuzz standard | plain run (machine zone) | TZ=UTC run | 5-zone matrix | survived all |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| cron-schedule | library | 5 | 2 | 3 | 4 | 3 | 5 | 0 |
| date-and-time | library | 2 | 0 | 0 | 1 | 1 | 1 | 1 |

## Sites found per operator and repo

| repo | sites | getter-local-to-utc | getter-utc-to-local | time-zone-option-dropped | day-arithmetic-as-24h |
| --- | --- | --- | --- | --- | --- |
| cron-schedule | 19 | 11 | 7 | 1 | 0 |
| date-and-time | 66 | 41 | 19 | 2 | 1 |

## Tests that pin the zone

Test and setup files that set `TZ` themselves. In those files no method can vary the zone, so they cap what any zone-based method can find.

| repo | test and setup files | files setting TZ |
| --- | --- | --- |
| cron-schedule | 7 | 2 |
| date-and-time | 74 | 18 |

## Runtime

Wall-clock time spent in each method over the valid mutants (tzfuzz ran two test processes at a time; the plain methods ran one at a time).

| method | total | per mutant |
| --- | --- | --- |
| tzfuzz quick | 345 s | 57.6 s |
| tzfuzz standard | 761 s | 152.2 s |
| plain run (machine zone) | 133 s | 19.0 s |
| TZ=UTC run | 132 s | 18.9 s |
| 5-zone matrix | 685 s | 97.8 s |

## False positives on the unmutated code

Tests that fail with no mutation. For tzfuzz, a confirmed failure on unmutated code is either a real bug in the project or a false positive; low-confidence failures are listed separately.

| repo | tzfuzz quick | tzfuzz standard | plain run (machine zone) | TZ=UTC run | 5-zone matrix |
| --- | --- | --- | --- | --- | --- |
| cron-schedule | 0 (+0 low) | 0 (+1 low) | 0 | 0 | 0 |
| date-and-time | 0 (+0 low) | 0 (+0 low) | 0 | 0 | 0 |

## Survivors

1 valid mutants were killed by no method.

No hand review recorded yet (eval/survivor-review.json).

## Hand verification of killed mutants

Each check recomputes the mutated expression with plain Node, outside tzfuzz, in a zone where the kill was reported and in one where it was not.

| mutant | expression | zone where killed | original | mutated | zone not killed | original | mutated |
| --- | --- | --- | --- | --- | --- | --- | --- |
| cron-schedule#4 | `new Date("2020-01-31T15:00:00Z").getMonth() -> new Date("2020-01-31T15:00:00Z").getUTCMonth()` | Asia/Tokyo | 1 | 0 | America/Los_Angeles | 0 | 0 |
| cron-schedule#5 | `new Date("2020-01-01T03:00:00Z").getUTCFullYear() -> new Date("2020-01-01T03:00:00Z").getFullYear()` | America/Los_Angeles | 2020 | 2019 | Asia/Tokyo | 2020 | 2020 |
| cron-schedule#1 | `new Date("2026-06-15T12:00:00Z").getHours() -> new Date("2026-06-15T12:00:00Z").getUTCHours()` | Asia/Tokyo | 21 | 12 | UTC | 12 | 12 |

## Threats to validity

- Operator realism: the operators are textual and hand-chosen. They model common time bugs but not the distribution of bugs real projects have.
- Test coverage ceiling: a mutant in code the tests do not exercise cannot be killed by any method that only reruns tests. The recall over detectable mutants removes that ceiling; the recall over all valid mutants includes it.
- Corpus selection: repos were picked because they run fast and cleanly under tzfuzz and have local-date logic in their source. That favors tzfuzz-friendly projects.
- Small samples: at most 25 mutants per repo, and mutants in one repo are not independent. Wilson intervals treat mutants as independent, so they are optimistic.
- Plain methods run through tzfuzz's own runner (same adapter, Vitest `--pool=forks`, `CI=1`), not through `npm test`, so that per-test results are comparable across methods.
- The naive matrix and the fake-instant matrix use real zones but a hand-picked set of five zones and two instants.
- A test is counted as killed only if it passed on the unmutated code under the same method, so tests that fail without mutation never count.

