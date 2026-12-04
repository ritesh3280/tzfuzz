import type { Preset } from './scenarios.js';
import { changeKindOf, type ShrunkFailure, type ZoneResult } from './shrink.js';
import { confirmedGroups, isConfirmed, type Failure, type SweepResult } from './sweep.js';
import { wallTime } from './tz.js';

export interface ReportOptions {
  dir: string;
  runner: string;
  preset: Preset;
  zones?: string[];
  year: number;
  concurrency: number;
  shrink: boolean;
}

export interface ReportInput {
  version: string;
  options: ReportOptions;
  sweep: SweepResult;
  shrunk: ShrunkFailure[];
  scenarioCount: number;
  startedAt: number;
  finishedAt: number;
  writtenTo?: string[];
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const twoDigits = (value: number) => String(value).padStart(2, '0');

function dateAndTime(instant: number, zone: string) {
  const wall = wallTime(instant, zone);
  return { date: `${wall.year}-${twoDigits(wall.month)}-${twoDigits(wall.day)}`, time: `${twoDigits(wall.hour)}:${twoDigits(wall.minute)}` };
}

export function formatRange(start: number, end: number, zone: string): string {
  const from = dateAndTime(start, zone);
  const to = dateAndTime(end, zone);
  const endsAtNextMidnight = to.time === '00:00' && dateAndTime(end - MINUTE, zone).date === from.date;
  if (to.date === from.date || endsAtNextMidnight) return `${from.date} ${from.time}–${endsAtNextMidnight ? '24:00' : to.time}`;
  return `${from.date} ${from.time} – ${to.date} ${to.time}`;
}

export function formatDuration(ms: number): string {
  if (ms < HOUR) return `${Math.round(ms / MINUTE)} min`;
  if (ms < 3 * DAY) return `${Number((ms / HOUR).toFixed(1))} h`;
  return `${Number((ms / DAY).toFixed(1))} days`;
}

export function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  return `UTC${sign}${twoDigits(Math.floor(Math.abs(minutes) / 60))}:${twoDigits(Math.abs(minutes) % 60)}`;
}

function at(instant: number, zone: string): string {
  const { date, time } = dateAndTime(instant, zone);
  return `${date} ${time}`;
}

function describeWindow(shrunk: Extract<ShrunkFailure, { outcome: 'shrunk' }>): string {
  const { window } = shrunk;
  const zone = shrunk.zonesSkipped ? 'UTC' : window.zone;
  const where = zone === 'UTC' ? 'UTC' : `local in ${zone}`;
  const alsoUtc = (text: string) => (zone === 'UTC' ? '' : ` (${text} UTC)`);
  const start = window.firstFailingInstant;
  const end = window.firstPassingInstantAfter;
  if (window.kind === 'zone-only') {
    const zonesFailing = shrunk.zones?.zones.filter((result) => result.status === 'failed').length ?? 0;
    return zonesFailing > 1 ? 'fails at every time checked' : `fails at every time checked in ${window.zone} (zone-only)`;
  }
  if (window.kind === 'unknown') return 'the failing time window wasn’t found';
  if (start !== null && end !== null && window.underAMinute) {
    return `fails for under a minute at ${at(start, zone)} ${where}${alsoUtc(at(start, 'UTC'))}`;
  }
  if (start !== null && end !== null) {
    return `fails ${formatRange(start, end, zone)} ${where}${alsoUtc(formatRange(start, end, 'UTC'))}, ${formatDuration(end - start)}`;
  }
  if (end !== null) return `fails until ${at(end, zone)} ${where}${alsoUtc(at(end, 'UTC'))}, from more than 180 days earlier`;
  if (start !== null) return `fails from ${at(start, zone)} ${where}${alsoUtc(at(start, 'UTC'))} until more than 180 days later`;
  return 'the failing time window’s edges weren’t found';
}

const MAX_ZONE_NAMES = 6;
const MAX_ZONES_PASSING_FOR_EXCEPT = 3;
const MAX_TESTS_LISTED = 5;

function zoneList(zones: ZoneResult[]): string {
  const names = zones.slice(0, MAX_ZONE_NAMES).map((zone) => zone.zone).join(', ');
  return zones.length > MAX_ZONE_NAMES ? `${names} and ${zones.length - MAX_ZONE_NAMES} more` : names;
}

function describeZones(shrunk: Extract<ShrunkFailure, { outcome: 'shrunk' }>): string | null {
  if (shrunk.zonesSkipped) return 'the project sets TZ itself, so times are in UTC and other zones weren’t tried';
  if (!shrunk.zones) return null;
  const applicable = shrunk.zones.zones.filter((zone) => zone.status !== 'not applicable');
  const failing = applicable.filter((zone) => zone.status === 'failed');
  const notChecked = applicable.filter((zone) => zone.status === 'not checked');
  const atTheChange = changeKindOf(shrunk.start.key) !== null;
  const counted = `(${failing.length} of ${applicable.length})`;
  switch (shrunk.zones.summary) {
    case 'every-zone':
      return atTheChange ? `fails at the clock change in every zone that has one ${counted}` : `fails in every zone tested ${counted}`;
    case 'ahead-of-utc':
      return `fails in every zone ahead of UTC ${counted}`;
    case 'behind-utc':
      return `fails in every zone behind UTC ${counted}`;
    case 'not-utc':
      return `fails in every zone not at UTC+00:00 ${counted}`;
    case 'listed': {
      const checked = applicable.length - notChecked.length;
      const unchecked = notChecked.length ? ` (${notChecked.length} not checked)` : '';
      const passing = applicable.filter((zone) => zone.status === 'passed');
      if (failing.length > MAX_ZONE_NAMES && notChecked.length === 0 && passing.length > 0 && passing.length <= MAX_ZONES_PASSING_FOR_EXCEPT) {
        return `fails in every zone except ${zoneList(passing)} ${counted}`;
      }
      return `fails in ${failing.length} of ${checked} zones${unchecked}${failing.length ? `: ${zoneList(failing)}` : ''}`;
    }
  }
}

export function describeFailure(shrunk: ShrunkFailure, failsAtRealTime = false): string {
  if (shrunk.outcome === 'not shrunk') return `not shrunk: ${shrunk.reason}`;
  const parts = [describeWindow(shrunk), describeZones(shrunk)];
  if (shrunk.window.edgePrecision === 'coarse') parts.push('edges to within a few minutes (runs took over 30 s)');
  if (shrunk.stopped) parts.push(`search stopped: ${shrunk.stopped.reason}`);
  if (failsAtRealTime) parts.push('also failing right now');
  return parts.filter((part) => part !== null).join('; ');
}

function split(input: ReportInput) {
  const shrunkById = new Map(input.shrunk.map((shrunk) => [shrunk.test.id, shrunk]));
  const confident = input.sweep.failuresByTestId.filter(isConfirmed);
  const groups = confirmedGroups(input.sweep.failuresByTestId);
  const lowConfidence = input.sweep.failuresByTestId.filter((failure) => !isConfirmed(failure));
  const passedSomewhere = input.sweep.baseline.excluded.filter((exclusion) => (exclusion.passedIn ?? []).length > 0);
  return { shrunkById, confident, groups, lowConfidence, passedSomewhere };
}

function failureLine(failure: Failure, shrunk: ShrunkFailure | undefined): string {
  if (shrunk) return describeFailure(shrunk, failure.failsAtRealTime);
  const ids = failure.scenariosInOrder.map((scenario) => scenario.scenario.id);
  return `fails in ${ids.length} scenario${ids.length === 1 ? '' : 's'}: ${ids.join(', ')}${failure.failsAtRealTime ? '; also failing right now' : ''}`;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

export function terminalSummary(input: ReportInput): string {
  const { shrunkById, confident, groups, lowConfidence, passedSomewhere } = split(input);
  const { sweep } = input;
  const seconds = ((input.finishedAt - input.startedAt) / 1000).toFixed(1);
  const lines = [
    `tzfuzz: ${plural(sweep.baseline.comparable, 'test')} compared across ${plural(input.scenarioCount, 'scenario')} in ${seconds} s: ${plural(confident.length, 'new failure')}${groups.length < confident.length ? ` in ${plural(groups.length, 'group')}` : ''}`,
  ];
  for (const [first, ...others] of groups) {
    const line = failureLine(first, shrunkById.get(first.test.id));
    if (others.length === 0) {
      lines.push(`  ✖ ${first.test.id}`, `    ${line}`);
      continue;
    }
    const members = [first, ...others];
    const listed = members.slice(0, MAX_TESTS_LISTED).map((member) => `    - ${member.test.id}`);
    const more = members.length > MAX_TESTS_LISTED ? [`    - and ${members.length - MAX_TESTS_LISTED} more`] : [];
    lines.push(`  ✖ ${members.length} tests fail in the same scenarios`, `    ${line}`, ...listed, ...more);
  }
  if (lowConfidence.length) lines.push(`  low confidence (failed, but not when re-run alone): ${lowConfidence.map((failure) => failure.test.id).join(', ')}`);
  if (passedSomewhere.length) lines.push(`  fail in your setup but passed in some scenarios: ${plural(passedSomewhere.length, 'test')}`);
  if (sweep.baseline.excluded.length) lines.push(`  excluded: ${plural(sweep.baseline.excluded.length, 'test')} (see the report)`);
  if (sweep.unmatched.length) lines.push(`  unmatched: ${plural(sweep.unmatched.length, 'result')} whose test names changed under the fake clock`);
  for (const crash of sweep.zoneCrashes ?? []) {
    lines.push(`  ✖ every run in ${crash.zone} crashed or timed out (${crash.runs} of ${crash.runs}); the baseline passes`);
  }
  if (sweep.errors.length) lines.push(`  errors: ${plural(sweep.errors.length, 'scenario')} produced no results`);
  if (input.writtenTo?.length) lines.push(`Reports: ${input.writtenTo.join(', ')}`);
  return lines.join('\n');
}

export function fence(text: string, language = ''): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${language}\n${text}\n${ticks}`;
}

const tableCell = (text: string) => text.replaceAll('|', '\\|');

function zoneTable(zones: ZoneResult[]): string {
  const rows = zones.map((zone) => `| ${zone.zone} | ${zone.offsetMinutes === null ? '' : formatOffset(zone.offsetMinutes)} | ${zone.status}${zone.reason ? ` (${tableCell(zone.reason)})` : ''} |`);
  return ['| zone | offset | result |', '| --- | --- | --- |', ...rows].join('\n');
}

const confidenceOf = (failure: Failure) =>
  failure.scenariosInOrder.map((scenario) => `${scenario.scenario.id}: ${scenario.confirmation}${scenario.zoneOverridden ? ' (zone overridden)' : ''}`).join(', ');

function shrunkDetail(shrunk: ShrunkFailure | undefined): string[] {
  if (shrunk?.outcome !== 'shrunk') return [];
  return [
    ...(shrunk.zones ? ['', zoneTable(shrunk.zones.zones)] : []),
    '',
    'Reproduce (this exact instant was run and failed). Look for this test’s own result in the output: other broken tests or hooks in the suite can make the command exit non-zero on their own.',
    '',
    fence(shrunk.repro, 'sh'),
  ];
}

function failureSection(group: Failure[], shrunk: ShrunkFailure | undefined): string {
  const [first] = group;
  if (group.length === 1) {
    return [`### ${first.test.id}`, '', failureLine(first, shrunk), '', `Scenarios: ${confidenceOf(first)}`, ...(first.test.message ? ['', fence(first.test.message)] : []), ...shrunkDetail(shrunk)].join('\n');
  }
  const members = group.flatMap((failure) => [
    `#### ${failure.test.id}`,
    '',
    `Scenarios: ${confidenceOf(failure)}`,
    ...(failure.test.message ? ['', fence(failure.test.message)] : []),
    '',
  ]);
  return [`### ${group.length} tests fail in the same scenarios`, '', failureLine(first, shrunk), ...shrunkDetail(shrunk), '', 'The reproduce command runs the first test of the group.', '', ...members].join('\n').trimEnd();
}

export function reportMarkdown(input: ReportInput): string {
  const { shrunkById, confident, groups, lowConfidence, passedSomewhere } = split(input);
  const { sweep, options } = input;
  const scope = options.zones ? `zones ${options.zones.join(', ')}` : `preset ${options.preset}`;
  const sections = [
    '# tzfuzz report',
    '',
    `tzfuzz ${input.version}, Node ${sweep.environment.node}, tzdata ${sweep.environment.tzdata ?? 'unknown'}, ${options.runner}, ${scope}, year ${options.year}, run ${new Date(input.startedAt).toISOString()}`,
    '',
    `${plural(sweep.baseline.comparable, 'test')} compared across ${plural(input.scenarioCount, 'scenario')}, ${plural(confident.length, 'new failure')}${groups.length < confident.length ? ` in ${plural(groups.length, 'group')}` : ''}.`,
  ];
  if (confident.length) sections.push('', '## New failures', '', groups.map((group) => failureSection(group, shrunkById.get(group[0].test.id))).join('\n\n'));
  if (lowConfidence.length) {
    sections.push('', '## Low confidence', '', 'These failed in a scenario but not when re-run alone, so they may depend on another test or be flaky.', '');
    sections.push(lowConfidence.map((failure) => `- ${failure.test.id}: ${confidenceOf(failure)}`).join('\n'));
  }
  if (passedSomewhere.length) {
    sections.push('', '## Fail in your setup but passed in some scenarios', '', 'Excluded from the comparison, but not simply broken: they depend on the zone or the time.', '');
    sections.push(passedSomewhere.map((exclusion) => `- ${exclusion.test.id} (${exclusion.reason}): passed in ${(exclusion.passedIn ?? []).map((scenario) => scenario.id).join(', ')}`).join('\n'));
  }
  if (sweep.baseline.excluded.length) {
    sections.push('', '## Excluded', '', sweep.baseline.excluded.map((exclusion) => `- ${exclusion.test.id}: ${exclusion.reason}`).join('\n'));
  }
  if (sweep.unmatched.length) {
    sections.push('', '## Unmatched', '', 'Failing results whose test names never appeared in the baseline, such as a name containing the date.', '');
    sections.push(sweep.unmatched.map((entry) => `- ${entry.test.id} in ${entry.scenario.id}`).join('\n'));
  }
  if (sweep.zoneCrashes) {
    sections.push('', '## Zones where every run crashed or timed out', '', 'The baseline and the clock control ran normally, so the project fails in these zones.', '');
    sections.push(sweep.zoneCrashes.map((crash) => `- ${crash.zone}: ${crash.runs} of ${crash.runs} runs, for example: ${crash.error}`).join('\n'));
  }
  if (sweep.errors.length) {
    sections.push('', '## Errors', '', sweep.errors.map((entry) => `- ${entry.scenario.id}: ${entry.error}`).join('\n'));
  }
  return `${sections.join('\n')}\n`;
}

export function reportJson(input: ReportInput): string {
  const { version, options, sweep, shrunk, startedAt, finishedAt } = input;
  const groups = confirmedGroups(sweep.failuresByTestId).map((members) => ({
    tests: members.map((failure) => ({ id: failure.test.id, message: failure.test.message ?? null })),
    shrunk: shrunk.find((entry) => entry.test.id === members[0].test.id) ?? null,
  }));
  return `${JSON.stringify(
    { schema: 1, tzfuzz: version, options, startedAt: new Date(startedAt).toISOString(), finishedAt: new Date(finishedAt).toISOString(), environment: sweep.environment, sweep, groups, shrunk },
    null,
    2,
  )}\n`;
}
