import { performance } from 'node:perf_hooks';

export interface ClockOptions {
  /** instant the fake "now starts at(in epoch ms)" */
  now: number;
  /** if true(default): fake time keeps moving forward from now
   *  if false: frozen at now */
  tick?: boolean;
}

let current: (() => void) | undefined;

export function isInstalled(): boolean {
  return current !== undefined;
}

/**
 * Replaces the global `Date` so that "now" (`new Date()`, `Date()`, `Date.now()`)
 * starts at `opts.now`. Everything else about `Date` is untouched.
 * Returns a function that puts the real `Date` back.
 */
export function installClock({ now, tick = true }: ClockOptions): () => void {
  if (current) {
    throw new Error('tzfuzz: a fake clock is already installed');
  }
  const RealDate = globalThis.Date;
  if (typeof now !== 'number' || Number.isNaN(new RealDate(now).getTime())) {
    throw new RangeError(`tzfuzz: invalid instant for the fake clock: ${now}`);
  }

  // Elapsed time comes from the monotonic clock: it never jumps when the system
  // clock is adjusted, and it isn't the Date.now we're about to replace.
  const perfNow = performance.now.bind(performance);
  const start = Math.floor(now);
  const installedAt = perfNow();
  // Real Date.now() always returns whole milliseconds, so ours does too.
  const fakeNow = tick
    ? () => start + Math.floor(perfNow() - installedAt)
    : () => start;

  const FakeDate = new Proxy(RealDate, {
    // new Date(...): only the no-argument form means "now". new Date(undefined) stays invalid.
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length === 0 ? [fakeNow()] : args, newTarget);
    },
    // Date(...) without new ignores its arguments and returns now as a string.
    apply(target) {
      return new target(fakeNow()).toString();
    },
    get(target, prop, receiver) {
      return prop === 'now' ? fakeNow : Reflect.get(target, prop, receiver);
    },
  });

  // Instances inherit `constructor` from Date.prototype. Point it at the proxy
  // so `date.constructor === Date` stays true while we're installed.
  const proto = RealDate.prototype;
  const originalConstructor = proto.constructor;
  proto.constructor = FakeDate;
  globalThis.Date = FakeDate;

  const uninstall = () => {
    // A second call, or a stale uninstall from an earlier install, does nothing.
    if (current !== uninstall) return;
    globalThis.Date = RealDate;
    proto.constructor = originalConstructor;
    current = undefined;
  };
  current = uninstall;
  return uninstall;
}
