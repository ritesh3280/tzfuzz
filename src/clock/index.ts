import { performance } from 'node:perf_hooks';

export interface ClockOptions {
  /** instant the fake "now starts at(in epoch ms)" */
  now: number;
  /** if true(default): fake time keeps moving forward from now
   *  if false: frozen at now */
  tick?: boolean;
  /**
   * Called on every use of the clock: `new Date(...)` with any arguments, `Date()`, `Date.now()`,
   * and every Intl `format()`/`formatToParts()`. The register uses it to notice a project changing TZ.
   */
  onUse?: () => void;
}

let current: (() => void) | undefined;

export function isInstalled(): boolean {
  return current !== undefined;
}

/**
 * Replaces the global `Date` so that "now" (`new Date()`, `Date()`, `Date.now()`)
 * starts at `opts.now`. Everything else about `Date` is untouched. Also makes
 * `Intl.DateTimeFormat`'s `format()` and `formatToParts()` use fake now when given no date.
 * Returns a function that puts the real `Date` and `Intl` methods back.
 */
export function installClock({ now, tick = true, onUse = () => {} }: ClockOptions): () => void {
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
  // What Date.now is while installed: the same function every time, so Date.now === Date.now.
  const nowFn = () => {
    onUse();
    return fakeNow();
  };

  const FakeDate = new Proxy(RealDate, {
    // new Date(...): only the no-argument form means "now". new Date(undefined) stays invalid.
    construct(target, args, newTarget) {
      onUse();
      return Reflect.construct(target, args.length === 0 ? [fakeNow()] : args, newTarget);
    },
    // Date(...) without new ignores its arguments and returns now as a string.
    apply(target) {
      onUse();
      return new target(fakeNow()).toString();
    },
    get(target, prop, receiver) {
      return prop === 'now' ? nowFn : Reflect.get(target, prop, receiver);
    },
  });

  // Patch Intl before touching Date: if it throws, nothing has changed yet.
  const restoreIntl = patchIntl(fakeNow, onUse);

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
    restoreIntl();
    current = undefined;
  };
  current = uninstall;
  return uninstall;
}

type FormatFn = (date?: Date | number) => string;

/**
 * `format()` and `formatToParts()` treat a missing date as "now", but they read the
 * engine's built-in clock, not `globalThis.Date`, so the Date proxy can't reach them.
 * Patches both on the prototype (so existing formatters are covered too) and returns
 * a function that puts the original property descriptors back.
 */
function patchIntl(fakeNow: () => number, onUse: () => void): () => void {
  const proto = Intl.DateTimeFormat.prototype;
  const formatDesc = Object.getOwnPropertyDescriptor(proto, 'format');
  const partsDesc = Object.getOwnPropertyDescriptor(proto, 'formatToParts');
  const realFormatGetter = formatDesc?.get;
  const realFormatToParts: Intl.DateTimeFormat['formatToParts'] | undefined = partsDesc?.value;
  if (!formatDesc || !realFormatGetter || !partsDesc || typeof realFormatToParts !== 'function') {
    throw new Error('tzfuzz: Intl.DateTimeFormat.prototype is not the built-in shape');
  }

  // Only `undefined` means now: format(null) is 1970, like the real one.
  const orNow = (date: Date | number | undefined) => (date === undefined ? fakeNow() : date);

  // `format` is a getter that returns a function bound to the formatter, the same
  // one every time. Keep that: one cached wrapper per formatter.
  const wrappers = new WeakMap<Intl.DateTimeFormat, FormatFn>();
  Object.defineProperty(proto, 'format', {
    ...formatDesc,
    get(this: Intl.DateTimeFormat) {
      let wrapper = wrappers.get(this);
      if (!wrapper) {
        // The real getter throws a TypeError if `this` isn't a formatter.
        const realFormat: FormatFn = realFormatGetter.call(this);
        wrapper = (date) => {
          onUse();
          return realFormat(orNow(date));
        };
        wrappers.set(this, wrapper);
      }
      return wrapper;
    },
  });

  Object.defineProperty(proto, 'formatToParts', {
    ...partsDesc,
    value: function formatToParts(this: Intl.DateTimeFormat, date?: Date | number) {
      onUse();
      return realFormatToParts.call(this, orNow(date));
    },
  });

  return () => {
    Object.defineProperty(proto, 'format', formatDesc);
    Object.defineProperty(proto, 'formatToParts', partsDesc);
  };
}
