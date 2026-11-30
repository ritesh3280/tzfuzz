import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { installClock, isInstalled } from '../dist/clock/index.js';

const RealDate = Date;
const AT = RealDate.UTC(2026, 2, 8, 7, 0); // 2026-03-08T07:00Z

// Every test installs through this, so a test that fails halfway
// can't leave the fake Date in place for the tests after it.
let uninstall = () => {};
function install(opts) {
  uninstall = installClock(opts);
}
afterEach(() => uninstall());

test('new Date() and Date.now() start at the chosen instant', () => {
  install({ now: AT });
  assert.ok(Math.abs(Date.now() - AT) < 50);
  assert.match(new Date().toISOString(), /^2026-03-08T07:00/);
});

test('dates built from arguments are unchanged', () => {
  install({ now: AT });
  assert.equal(new Date(0).getTime(), 0);
  assert.equal(new Date(2026, 0, 1).getTime(), new RealDate(2026, 0, 1).getTime());
  assert.equal(new Date('2026-01-01').getTime(), RealDate.UTC(2026, 0, 1));
  assert.ok(Number.isNaN(new Date(undefined).getTime()));
});

test('Date() without new returns fake now as a string', () => {
  install({ now: AT, tick: false });
  assert.equal(typeof Date(), 'string');
  assert.equal(Date(), new RealDate(AT).toString());
  assert.equal(Date('1999'), Date());
});

test('instanceof, constructor and static methods still work', () => {
  install({ now: AT });
  const d = new Date();
  assert.ok(d instanceof Date);
  assert.ok(d instanceof RealDate);
  assert.ok(new RealDate() instanceof Date);
  assert.equal(d.constructor, Date);
  assert.equal(Object.prototype.toString.call(d), '[object Date]');
  assert.equal(Date.UTC(2026, 0, 1), RealDate.UTC(2026, 0, 1));
  assert.equal(Date.parse('2026-01-01T00:00:00Z'), RealDate.UTC(2026, 0, 1));
});

test('subclasses of Date get fake now', () => {
  install({ now: AT, tick: false });
  class MyDate extends Date {}
  const d = new MyDate();
  assert.ok(d instanceof MyDate);
  assert.equal(d.getTime(), AT);
});

test('Date.now returns whole milliseconds and is the same function each time', () => {
  install({ now: AT + 0.5 });
  assert.ok(Number.isInteger(Date.now()));
  assert.equal(Date.now, Date.now);
});

test('a ticking clock moves with real time', async () => {
  install({ now: AT });
  const before = Date.now();
  await sleep(50);
  const moved = Date.now() - before;
  // Loose upper bound: timers can fire late on a busy machine.
  assert.ok(moved >= 45 && moved < 200, `moved ${moved} ms`);
});

test('a frozen clock does not move', async () => {
  install({ now: AT, tick: false });
  await sleep(20);
  assert.equal(Date.now(), AT);
  assert.equal(new Date().getTime(), AT);
});

test('uninstall restores the real Date, and a second call does nothing', () => {
  install({ now: AT });
  assert.ok(isInstalled());
  uninstall();
  assert.equal(Date, RealDate);
  assert.equal(Date.prototype.constructor, RealDate);
  assert.ok(!isInstalled());
  uninstall();
  assert.equal(Date, RealDate);
});

test('installing twice throws', () => {
  install({ now: AT });
  assert.throws(() => installClock({ now: AT }), /already installed/);
});

test('an invalid instant is rejected and nothing is installed', () => {
  assert.throws(() => installClock({ now: NaN }), RangeError);
  assert.throws(() => installClock({ now: 9e15 }), RangeError);
  assert.ok(!isInstalled());
  assert.equal(Date, RealDate);
});

// UTC so the expected strings don't depend on this machine's time zone.
const DAY = { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' };
const DTF = Intl.DateTimeFormat.prototype;
const realFormatDesc = Object.getOwnPropertyDescriptor(DTF, 'format');
const realPartsDesc = Object.getOwnPropertyDescriptor(DTF, 'formatToParts');

test('Intl format() and formatToParts() with no date use fake now', () => {
  install({ now: AT, tick: false });
  const f = new Intl.DateTimeFormat('en-US', DAY);
  assert.equal(f.format(), '03/08/2026');
  assert.equal(f.format(undefined), '03/08/2026');
  assert.deepEqual(f.formatToParts(), f.formatToParts(AT));
  assert.equal(f.formatToParts().find((p) => p.type === 'month').value, '03');
});

test('Intl formatting of explicit dates is unchanged', () => {
  install({ now: AT, tick: false });
  const f = new Intl.DateTimeFormat('en-US', DAY);
  assert.equal(f.format(0), '01/01/1970');
  assert.equal(f.format(null), '01/01/1970');
  assert.equal(f.format(RealDate.UTC(2000, 0, 15)), '01/15/2000');
});

test('Intl format stays bound and cached, including formatters made before install', () => {
  const early = new Intl.DateTimeFormat('en-US', DAY);
  install({ now: AT, tick: false });
  const f = new Intl.DateTimeFormat('en-US', DAY);
  assert.equal(f.format, f.format);
  const detached = f.format;
  assert.equal(detached(), '03/08/2026');
  assert.deepEqual([AT, 0].map(f.format), ['03/08/2026', '01/01/1970']);
  assert.equal(early.format(), '03/08/2026');
});

test('Intl methods still reject a this that is not a formatter', () => {
  install({ now: AT });
  assert.throws(() => DTF.format, TypeError);
  assert.throws(() => DTF.formatToParts.call({}), TypeError);
});

test('uninstall restores the original Intl methods', () => {
  install({ now: AT });
  uninstall();
  assert.deepEqual(Object.getOwnPropertyDescriptor(DTF, 'format'), realFormatDesc);
  assert.deepEqual(Object.getOwnPropertyDescriptor(DTF, 'formatToParts'), realPartsDesc);
});

test('onUse is called on every use of Date and of Intl formatting, and stops after uninstall', () => {
  let uses = 0;
  install({ now: AT, onUse: () => uses++ });
  const f = new Intl.DateTimeFormat('en-US', DAY);
  const steps = [
    () => new Date(), // now
    () => new Date('2026-03-10T00:00:00Z'), // a fixed date: the zone still matters
    () => Date(),
    () => Date.now(),
    () => f.format(),
    () => f.format(0), // an explicit date
    () => f.formatToParts(),
  ];
  for (const [i, step] of steps.entries()) {
    const before = uses;
    step();
    assert.ok(uses > before, `step ${i} did not call onUse`);
  }
  assert.equal(Date.now, Date.now); // still the same function
  uninstall();
  const before = uses;
  new Date();
  Date.now();
  new Intl.DateTimeFormat('en-US', DAY).format();
  assert.equal(uses, before);
});
