import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalZone, effectiveZone, zoneCheck } from '../dist/clock/zone-check.js';

// Runs fn with this process's zone switched, then puts the original back.
function inZone(zone, fn) {
  const original = process.env.TZ;
  try {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
    return fn();
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
}

test('canonicalZone: aliases of a valid name compare equal', () => {
  assert.equal(canonicalZone('Asia/Calcutta'), canonicalZone('Asia/Kolkata'));
  assert.equal(canonicalZone('Etc/UTC'), canonicalZone('UTC'));
  for (const tz of [undefined, '', 'Mars/Base']) assert.equal(canonicalZone(tz), undefined, String(tz));
});

test('effectiveZone: the zone the process really uses, following changes to TZ', () => {
  assert.equal(inZone('Asia/Tokyo', effectiveZone), 'Asia/Tokyo');
  assert.equal(inZone(':Asia/Tokyo', effectiveZone), 'Asia/Tokyo');
  assert.equal(inZone('UTC', effectiveZone), 'UTC');
  // Intl accepts "asia/tokyo" when it's passed explicitly, but Node doesn't resolve it as TZ:
  // Linux runs it as UTC, and on macOS Date and Intl disagree. The effective zone is unknown.
  assert.equal(inZone('asia/tokyo', effectiveZone), undefined);
});

test('zoneCheck: reports the first real change once, and nothing for a real alias', () => {
  const reports = [];
  inZone('Asia/Tokyo', () => {
    const check = zoneCheck('Asia/Tokyo', (actual) => reports.push(actual));
    check();
    process.env.TZ = ':Asia/Tokyo'; // the same zone, spelled differently
    check();
    check();
    assert.deepEqual(reports, []);
    process.env.TZ = 'asia/tokyo'; // looks the same, but Node doesn't resolve it
    check();
    process.env.TZ = 'UTC';
    check();
  });
  assert.deepEqual(reports, ['asia/tokyo']); // once per process, then it stops checking
});

test('zoneCheck: an alias of the expected zone by canonical name is not reported', () => {
  const reports = [];
  inZone('Asia/Calcutta', () => zoneCheck('Asia/Kolkata', (actual) => reports.push(actual))());
  assert.deepEqual(reports, []);
});

test('zoneCheck: unset and empty TZ are judged by the zone they lead to', () => {
  // Unset: this machine's zone. Empty: UTC. Reported when that isn't the expected zone.
  const cases = [
    [undefined, 'America/New_York', [undefined]],
    ['', 'UTC', ['']],
    [undefined, 'Asia/Tokyo', []], // a machine already in the expected zone: nothing changed
  ];
  for (const [value, effective, want] of cases) {
    const reports = [];
    zoneCheck('Asia/Tokyo', (actual) => reports.push(actual), () => value, () => effective)();
    assert.deepEqual(reports, want, `${value} -> ${effective}`);
  }
});

test("zoneCheck: a failing report never breaks the project's tests", () => {
  const check = zoneCheck('Asia/Tokyo', () => { throw new Error('disk full'); }, () => 'UTC', () => 'UTC');
  assert.doesNotThrow(check);
});
