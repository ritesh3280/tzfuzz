const IDENTIFIER_CHAIN = String.raw`[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*`;
const DAY_MS = 86400000;

const LOCAL_GETTERS = ['getFullYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes'];

const DATE_PART = String.raw`(?:\d{4}|\$\{[^}]+\})-(?:\d{2}|\$\{[^}]+\})-(?:\d{2}|\$\{[^}]+\})`;
const CLOCK_PART = String.raw`(?:\d{2}|\$\{[^}]+\}):(?:\d{2}|\$\{[^}]+\})(?::(?:\d{2}|\$\{[^}]+\})(?:\.\d+)?)?`;
const DATE_ONLY = new RegExp(`^${DATE_PART}$`);
const LOCAL_DATE_TIME = new RegExp(`^${DATE_PART}T${CLOCK_PART}$`);

export function maskComments(source) {
  let masked = '';
  let index = 0;
  let quote = null;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (quote) {
      masked += char;
      if (char === '\\') {
        masked += next ?? '';
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
    } else if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index);
      const stop = end === -1 ? source.length : end;
      masked += ' '.repeat(stop - index);
      index = stop;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      const stop = end === -1 ? source.length : end + 2;
      masked += source.slice(index, stop).replace(/[^\n]/g, ' ');
      index = stop;
    } else {
      if (char === '"' || char === "'" || char === '`') quote = char;
      masked += char;
      index += 1;
    }
  }
  return masked;
}

export function matchingClose(source, openIndex) {
  const closers = { '(': ')', '[': ']', '{': '}' };
  const stack = [];
  let quote = null;
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if (closers[char]) {
      stack.push(closers[char]);
    } else if (char === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return index;
    }
  }
  return -1;
}

export function topLevelArguments(source, openIndex, closeIndex) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let partStart = openIndex + 1;
  for (let index = openIndex + 1; index < closeIndex; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if ('([{'.includes(char)) {
      depth += 1;
    } else if (')]}'.includes(char)) {
      depth -= 1;
    } else if (char === ',' && depth === 0) {
      parts.push({ start: partStart, end: index });
      partStart = index + 1;
    }
  }
  if (source.slice(partStart, closeIndex).trim() !== '') parts.push({ start: partStart, end: closeIndex });
  return parts;
}

function trimmed(source, { start, end }) {
  const text = source.slice(start, end);
  const leading = text.length - text.trimStart().length;
  return { start: start + leading, end: start + leading + text.trim().length };
}

function matches(pattern, text) {
  return text.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`));
}

function* callsOpenedBy(source, masked, pattern) {
  for (const match of matches(pattern, masked)) {
    const open = match.index + match[0].length - 1;
    const close = matchingClose(masked, open);
    if (close === -1) continue;
    const ranges = topLevelArguments(masked, open, close).map((part) => trimmed(masked, part));
    yield { match, start: match.index, open, close, end: close + 1, ranges, args: ranges.map((range) => source.slice(range.start, range.end)) };
  }
}

const dateConstructorCalls = (source, masked) => callsOpenedBy(source, masked, /\bnew\s+Date\(/);

function* functionCalls(source, masked, names) {
  const pattern = new RegExp(`(?<![.\\w$])(?<!function\\s+)(${names.join('|')})\\(`);
  for (const call of callsOpenedBy(source, masked, pattern)) {
    if (!/^\s*(?::[^=;,)]+)?\{/.test(masked.slice(call.end))) yield { ...call, name: call.match[1] };
  }
}

const importsFrom = (masked, packages) => new RegExp(`(?:from\\s*|require\\()['"](?:${packages})(?:/[^'"]*)?['"]`).test(masked);

const operator = (id, family, find, { instantDependent = false } = {}) => ({ id, family, instantDependent, find });

const getterSwap = (id, from, to, options) =>
  operator(
    id,
    'a',
    (source, masked) =>
      [...matches(new RegExp(`\\.(${from.join('|')})\\(\\)`), masked)].map((match) => ({
        start: match.index,
        end: match.index + match[0].length,
        replacement: `.${to(match[1])}()`,
      })),
    options,
  );

const toUtcGetter = (name) => `getUTC${name.slice(3)}`;

const getterLocalToUtc = getterSwap('getter-local-to-utc', LOCAL_GETTERS.filter((name) => name !== 'getFullYear'), toUtcGetter);
const yearGetterLocalToUtc = getterSwap('year-getter-local-to-utc', ['getFullYear'], toUtcGetter, { instantDependent: true });
const getterUtcToLocal = getterSwap('getter-utc-to-local', LOCAL_GETTERS.map(toUtcGetter), (name) => `get${name.slice(6)}`);

function* setDateArithmetic(source, masked) {
  const prefix = new RegExp(`(${IDENTIFIER_CHAIN})\\.setDate\\(\\s*\\1\\.getDate\\(\\)\\s*([+-])`);
  for (const match of matches(prefix, masked)) {
    const open = match.index + match[0].indexOf('.setDate(') + '.setDate'.length;
    const close = matchingClose(masked, open);
    if (close === -1) continue;
    const [, receiver, sign] = match;
    const amount = source.slice(match.index + match[0].length, close).trim();
    yield { start: match.index, end: close + 1, replacement: `${receiver}.setTime(${receiver}.getTime() ${sign} (${amount}) * ${DAY_MS})` };
  }
}

function* constructorDayArithmetic(source, masked) {
  for (const { start, end, args } of dateConstructorCalls(source, masked)) {
    if (args.length < 3 || args[0].startsWith('Date.UTC')) continue;
    const arithmetic = args[2].match(/^(.*\.get(?:UTC)?Date\(\))\s*([+-])\s*(.+)$/s);
    if (!arithmetic) continue;
    const [, base, sign, amount] = arithmetic;
    const unshifted = [args[0], args[1], base, ...args.slice(3)].join(', ');
    yield { start, end, replacement: `new Date(new Date(${unshifted}).getTime() ${sign} (${amount}) * ${DAY_MS})` };
  }
}

function* dateFnsDayArithmetic(source, masked) {
  if (!importsFrom(masked, 'date-fns')) return;
  for (const { start, end, name, args } of functionCalls(source, masked, ['addDays', 'subDays'])) {
    if (args.length !== 2) continue;
    const sign = name === 'addDays' ? '+' : '-';
    yield { start, end, replacement: `new Date(new Date(${args[0]}).getTime() ${sign} (${args[1]}) * ${DAY_MS})` };
  }
}

function* calendarDayMethods(source, masked) {
  if (importsFrom(masked, 'dayjs|moment|moment-timezone')) {
    for (const { start, end, match, args } of callsOpenedBy(source, masked, /\.(add|subtract)\(/)) {
      if (args.length === 2 && /^['"](?:day|days|d)['"]$/.test(args[1])) {
        yield { start, end, replacement: `.${match[1]}((${args[0]}) * 24, 'hour')` };
      }
    }
  }
  if (importsFrom(masked, 'luxon')) {
    for (const { start, end, match, args } of callsOpenedBy(source, masked, /\.(plus|minus)\(/)) {
      const days = args.length === 1 ? args[0].match(/^\{\s*days(?:\s*:\s*([^,}]+?))?\s*\}$/) : null;
      if (days) yield { start, end, replacement: `.${match[1]}({ hours: (${days[1] ?? 'days'}) * 24 })` };
    }
  }
}

const dayArithmeticAsMilliseconds = operator(
  'day-arithmetic-as-24h',
  'b',
  (source, masked) => [setDateArithmetic, constructorDayArithmetic, dateFnsDayArithmetic, calendarDayMethods].flatMap((find) => [...find(source, masked)]),
  { instantDependent: true },
);

const constructorLocalToUtc = operator('constructor-local-to-utc', 'c', (source, masked) =>
  [...dateConstructorCalls(source, masked)]
    .filter(({ args }) => args.length >= 2 && !args[0].startsWith('Date.UTC'))
    .map(({ start, open, close, end }) => ({ start, end, replacement: `new Date(Date.UTC(${source.slice(open + 1, close)}))` })),
);

const constructorUtcToLocal = operator('constructor-utc-to-local', 'c', (source, masked) => {
  const sites = [];
  for (const { start, end, ranges, args } of dateConstructorCalls(source, masked)) {
    if (args.length !== 1 || !args[0].startsWith('Date.UTC(')) continue;
    const innerOpen = ranges[0].start + 'Date.UTC'.length;
    if (matchingClose(masked, innerOpen) !== ranges[0].end - 1) continue;
    sites.push({ start, end, replacement: `new Date(${source.slice(innerOpen + 1, ranges[0].end - 1)})` });
  }
  return sites;
});

const stringDateParsing = (id, accepts, suffix) =>
  operator(id, 'd', (source, masked) => {
    const sites = [];
    for (const { ranges, args } of dateConstructorCalls(source, masked)) {
      const literal = args.length === 1 ? args[0].match(/^(['"`])(.*)\1$/s) : null;
      if (!literal || !accepts.test(literal[2])) continue;
      sites.push({ start: ranges[0].end - 1, end: ranges[0].end - 1, replacement: suffix });
    }
    return sites;
  });

const dateOnlyStringToLocal = stringDateParsing('date-only-string-to-local', DATE_ONLY, 'T00:00:00');
const localStringToUtc = stringDateParsing('local-string-to-utc', LOCAL_DATE_TIME, 'Z');

const timezoneOffsetEdit = (id, replacementSuffix) =>
  operator(id, 'e', (source, masked) =>
    [...matches(/\.getTimezoneOffset\(\)/, masked)].map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
      replacement: `${match[0]}${replacementSuffix}`,
    })),
  );

const timezoneOffsetNegated = timezoneOffsetEdit('timezone-offset-negated', ' * -1');
const timezoneOffsetZero = timezoneOffsetEdit('timezone-offset-zero', ' * 0');

const TYPE_KEYWORD = /^(string|number|boolean|undefined|null|unknown|any)\b/;

function valueEnd(masked, from) {
  let depth = 0;
  let quote = null;
  for (let index = from; index < masked.length; index += 1) {
    const char = masked[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if ('([{'.includes(char)) {
      depth += 1;
    } else if (')]}'.includes(char)) {
      if (depth === 0) return index;
      depth -= 1;
    } else if (char === ',' && depth === 0) {
      return index;
    }
  }
  return -1;
}

const timeZoneOptionDropped = operator('time-zone-option-dropped', 'f', (source, masked) => {
  if (!/DateTimeFormat|toLocale\w*String/.test(masked)) return [];
  const sites = [];
  for (const match of matches(/([{,]\s*)timeZone\b(\s*:\s*)?/, masked)) {
    const propertyStart = match.index + match[1].length;
    const valueStart = match.index + match[0].length;
    if (match[2] && TYPE_KEYWORD.test(masked.slice(valueStart))) continue;
    const end = match[2] ? valueEnd(masked, valueStart) : valueStart + masked.slice(valueStart).match(/^\s*/)[0].length;
    if (end === -1 || !',}'.includes(masked[end])) continue;
    const isLast = masked[end] === '}';
    const start = isLast && match[1].startsWith(',') ? match.index : propertyStart;
    sites.push({ start, end: isLast ? end : end + 1, replacement: '' });
  }
  return sites;
});

function luxonInUtc(masked, pattern) {
  if (!importsFrom(masked, 'luxon')) return [];
  return [...matches(pattern, masked)].map((match) => ({ start: match.index, end: match.index, replacement: '.toUTC()' }));
}

const DAY_BOUNDARIES ={ startOfDay: '0, 0, 0, 0', endOfDay: '23, 59, 59, 999' };

const dayBoundaryInUtc = operator(
  'day-boundary-in-utc',
  'g',
  (source, masked) => {
    const pattern = /\.setHours\(\s*(?:0\s*,\s*0\s*,\s*0\s*,\s*0|23\s*,\s*59\s*,\s*59\s*,\s*999)\s*\)/;
    const sites = [...matches(pattern, masked)].map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
      replacement: `.setUTCHours${match[0].slice('.setHours'.length)}`,
    }));
    sites.push(...luxonInUtc(masked, /\.(?:startOf|endOf)\(\s*['"]day['"]\s*\)/));
    if (!importsFrom(masked, 'date-fns')) return sites;
    for (const { start, end, name, args } of functionCalls(source, masked, Object.keys(DAY_BOUNDARIES))) {
      if (args.length === 1) sites.push({ start, end, replacement: `new Date(new Date(${args[0]}).setUTCHours(${DAY_BOUNDARIES[name]}))` });
    }
    return sites;
  },
  { instantDependent: true },
);

const isoDate = (expression) => `${expression}.toISOString().slice(0, 10)`;

const isoSliceForLocalDate = operator(
  'iso-slice-for-local-date',
  'h',
  (source, masked) => {
    const sites = [];
    const template = new RegExp(
      `\\$\\{\\s*(${IDENTIFIER_CHAIN})\\.getFullYear\\(\\)\\s*\\}-\\$\\{[^}]*\\.getMonth\\(\\)[^}]*\\}-\\$\\{[^}]*\\.getDate\\(\\)[^}]*\\}`,
    );
    for (const match of matches(template, masked)) {
      sites.push({ start: match.index, end: match.index + match[0].length, replacement: `\${${isoDate(match[1])}}` });
    }
    const localeFormat = new RegExp(`(${IDENTIFIER_CHAIN})\\.toLocaleDateString\\(\\s*['"](?:en-CA|sv-SE)['"]`);
    for (const match of matches(localeFormat, masked)) {
      const open = match.index + match[0].indexOf('.toLocaleDateString(') + '.toLocaleDateString'.length;
      const close = matchingClose(masked, open);
      if (close !== -1) sites.push({ start: match.index, end: close + 1, replacement: isoDate(match[1]) });
    }
    sites.push(...luxonInUtc(masked, /\.(?:toISODate\(\)|toFormat\(\s*['"]yyyy-MM-dd['"]\s*\))/));
    if (importsFrom(masked, 'date-fns')) {
      for (const { start, end, args } of functionCalls(source, masked, ['format'])) {
        if (args.length === 2 && /^['"]yyyy-MM-dd['"]$/.test(args[1])) sites.push({ start, end, replacement: isoDate(`new Date(${args[0]})`) });
      }
    }
    if (importsFrom(masked, 'dayjs')) {
      for (const { start, end, args } of functionCalls(source, masked, ['dayjs'])) {
        const format = masked.slice(end).match(/^\.format\(\s*['"]YYYY-MM-DD['"]\s*\)/);
        if (format && args.length <= 1) sites.push({ start, end: end + format[0].length, replacement: isoDate(`new Date(${args.join('')})`) });
      }
    }
    return sites;
  },
  { instantDependent: true },
);

const monthAddWithoutClamp = operator(
  'month-add-without-clamp',
  'i',
  (source, masked) => {
    const sites = [];
    if (importsFrom(masked, 'date-fns')) {
      for (const { start, end, name, args } of functionCalls(source, masked, ['addMonths', 'subMonths'])) {
        if (args.length !== 2) continue;
        const sign = name === 'addMonths' ? '+' : '-';
        const date = `new Date(${args[0]})`;
        sites.push({ start, end, replacement: `new Date(${date}.setMonth(${date}.getMonth() ${sign} (${args[1]})))` });
      }
    }
    for (const { end, args } of callsOpenedBy(source, masked, /\bif\s*\(/)) {
      if (!/\.get(?:UTC)?(?:Date|Month)\(\)/.test(args.join(','))) continue;
      const clamp = masked.slice(end).match(new RegExp(`^(\\s*\\{?\\s*${IDENTIFIER_CHAIN})(\\.set(?:UTC)?Date\\(0\\))`));
      if (!clamp) continue;
      const start = end + clamp[1].length;
      sites.push({ start, end: start + clamp[2].length, replacement: '.getTime()' });
    }
    return sites;
  },
  { instantDependent: true },
);

export const OPERATORS = [
  getterLocalToUtc,
  yearGetterLocalToUtc,
  getterUtcToLocal,
  dayArithmeticAsMilliseconds,
  monthAddWithoutClamp,
  constructorLocalToUtc,
  constructorUtcToLocal,
  dateOnlyStringToLocal,
  localStringToUtc,
  timezoneOffsetNegated,
  timezoneOffsetZero,
  timeZoneOptionDropped,
  dayBoundaryInUtc,
  isoSliceForLocalDate,
];

export function findSites(source, operators = OPERATORS) {
  const masked = maskComments(source);
  return operators.flatMap(({ id, family, find }) => find(source, masked).map((site) => ({ operator: id, family, ...site })));
}

export function applySite(source, site) {
  return source.slice(0, site.start) + site.replacement + source.slice(site.end);
}
