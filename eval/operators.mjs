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

function* matches(pattern, text) {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  for (const match of text.matchAll(global)) yield match;
}

function* dateConstructorCalls(masked) {
  for (const match of matches(/\bnew\s+Date\(/, masked)) {
    const open = match.index + match[0].length - 1;
    const close = matchingClose(masked, open);
    if (close === -1) continue;
    const args = topLevelArguments(masked, open, close).map((part) => trimmed(masked, part));
    yield { start: match.index, open, close, args };
  }
}

const getterSwap = (id, from, to) => ({
  id,
  family: 'a',
  find(source, masked) {
    const sites = [];
    for (const match of matches(new RegExp(`\\.(${from.join('|')})\\(\\)`), masked)) {
      const name = match[1];
      sites.push({ start: match.index, end: match.index + match[0].length, replacement: `.${to(name)}()` });
    }
    return sites;
  },
});

const getterLocalToUtc = getterSwap('getter-local-to-utc', LOCAL_GETTERS, (name) => `getUTC${name.slice(3)}`);

const getterUtcToLocal = getterSwap(
  'getter-utc-to-local',
  LOCAL_GETTERS.map((name) => `getUTC${name.slice(3)}`),
  (name) => `get${name.slice(6)}`,
);

const dayArithmeticAsMilliseconds = {
  id: 'day-arithmetic-as-24h',
  family: 'b',
  find(source, masked) {
    const sites = [];
    const prefix = new RegExp(`(${IDENTIFIER_CHAIN})\\.setDate\\(\\s*\\1\\.getDate\\(\\)\\s*([+-])`);
    for (const match of matches(prefix, masked)) {
      const open = match.index + match[0].indexOf('.setDate(') + '.setDate'.length;
      const close = matchingClose(masked, open);
      if (close === -1) continue;
      const receiver = match[1];
      const amount = source.slice(match.index + match[0].length, close).trim();
      sites.push({
        start: match.index,
        end: close + 1,
        replacement: `${receiver}.setTime(${receiver}.getTime() ${match[2]} (${amount}) * ${DAY_MS})`,
      });
    }
    return sites;
  },
};

const constructorLocalToUtc = {
  id: 'constructor-local-to-utc',
  family: 'c',
  find(source, masked) {
    const sites = [];
    for (const { start, open, close, args } of dateConstructorCalls(masked)) {
      if (args.length < 2 || masked.slice(args[0].start, args[0].end).startsWith('Date.UTC')) continue;
      const argumentList = source.slice(open + 1, close);
      sites.push({ start, end: close + 1, replacement: `new Date(Date.UTC(${argumentList}))` });
    }
    return sites;
  },
};

const constructorUtcToLocal = {
  id: 'constructor-utc-to-local',
  family: 'c',
  find(source, masked) {
    const sites = [];
    for (const { start, close, args } of dateConstructorCalls(masked)) {
      if (args.length !== 1 || !masked.slice(args[0].start, args[0].end).startsWith('Date.UTC(')) continue;
      const innerOpen = args[0].start + 'Date.UTC'.length;
      if (matchingClose(masked, innerOpen) !== args[0].end - 1) continue;
      sites.push({ start, end: close + 1, replacement: `new Date(${source.slice(innerOpen + 1, args[0].end - 1)})` });
    }
    return sites;
  },
};

const stringLiteralArgument = (source, { start, end }) => {
  const quote = source[start];
  if (!['"', "'", '`'].includes(quote) || source[end - 1] !== quote || end - start < 2) return null;
  return { quote, content: source.slice(start + 1, end - 1), closeQuote: end - 1 };
};

const stringDateParsing = (id, accepts, suffix) => ({
  id,
  family: 'd',
  find(source, masked) {
    const sites = [];
    for (const { args } of dateConstructorCalls(masked)) {
      if (args.length !== 1) continue;
      const literal = stringLiteralArgument(source, args[0]);
      if (!literal || !accepts.test(literal.content)) continue;
      sites.push({ start: literal.closeQuote, end: literal.closeQuote, replacement: suffix });
    }
    return sites;
  },
});

const dateOnlyStringToLocal = stringDateParsing('date-only-string-to-local', DATE_ONLY, 'T00:00:00');
const localStringToUtc = stringDateParsing('local-string-to-utc', LOCAL_DATE_TIME, 'Z');

const timezoneOffsetEdit = (id, replacementSuffix) => ({
  id,
  family: 'e',
  find(source, masked) {
    return [...matches(/\.getTimezoneOffset\(\)/, masked)].map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
      replacement: `${match[0]}${replacementSuffix}`,
    }));
  },
});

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

const timeZoneOptionDropped = {
  id: 'time-zone-option-dropped',
  family: 'f',
  find(source, masked) {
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
      const stop = isLast ? end : end + 1;
      sites.push({ start, end: stop, replacement: '' });
    }
    return sites;
  },
};

const startOfDayInUtc = {
  id: 'day-boundary-in-utc',
  family: 'g',
  find(source, masked) {
    const pattern = /\.setHours\(\s*(?:0\s*,\s*0\s*,\s*0\s*,\s*0|23\s*,\s*59\s*,\s*59\s*,\s*999)\s*\)/;
    return [...matches(pattern, masked)].map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
      replacement: `.setUTCHours${match[0].slice('.setHours'.length)}`,
    }));
  },
};

const isoSliceForLocalDate = {
  id: 'iso-slice-for-local-date',
  family: 'h',
  find(source, masked) {
    const sites = [];
    const template = new RegExp(
      `\\$\\{\\s*(${IDENTIFIER_CHAIN})\\.getFullYear\\(\\)\\s*\\}-\\$\\{[^}]*\\.getMonth\\(\\)[^}]*\\}-\\$\\{[^}]*\\.getDate\\(\\)[^}]*\\}`,
    );
    for (const match of matches(template, masked)) {
      sites.push({ start: match.index, end: match.index + match[0].length, replacement: `\${${match[1]}.toISOString().slice(0, 10)}` });
    }
    const localeFormat = new RegExp(`(${IDENTIFIER_CHAIN})\\.toLocaleDateString\\(\\s*['"](?:en-CA|sv-SE)['"]`);
    for (const match of matches(localeFormat, masked)) {
      const open = match.index + match[0].indexOf('.toLocaleDateString(') + '.toLocaleDateString'.length;
      const close = matchingClose(masked, open);
      if (close === -1) continue;
      sites.push({ start: match.index, end: close + 1, replacement: `${match[1]}.toISOString().slice(0, 10)` });
    }
    return sites;
  },
};

export const OPERATORS = [
  getterLocalToUtc,
  getterUtcToLocal,
  dayArithmeticAsMilliseconds,
  constructorLocalToUtc,
  constructorUtcToLocal,
  dateOnlyStringToLocal,
  localStringToUtc,
  timezoneOffsetNegated,
  timezoneOffsetZero,
  timeZoneOptionDropped,
  startOfDayInUtc,
  isoSliceForLocalDate,
];

export function findSites(source, operators = OPERATORS) {
  const masked = maskComments(source);
  return operators.flatMap((operator) =>
    operator.find(source, masked).map((site) => ({ operator: operator.id, family: operator.family, ...site })),
  );
}

export function applySite(source, site) {
  return source.slice(0, site.start) + site.replacement + source.slice(site.end);
}
