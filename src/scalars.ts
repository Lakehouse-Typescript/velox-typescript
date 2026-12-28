import { VeloxError } from './errors.js';
import { compareValues, equalValues } from './keys.js';

export interface CastTypes {
  boolean: boolean;
  integer: number;
  bigint: bigint;
  double: number;
  varchar: string;
}
export type CastType = keyof CastTypes;

export function boolean(value: unknown): boolean | null {
  if (value === null || typeof value === 'boolean') return value;
  throw new VeloxError('TYPE', 'Expected a boolean');
}

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  throw new VeloxError('TYPE', 'Expected a string');
}

function numeric(value: unknown): number | bigint {
  if (typeof value === 'number' || typeof value === 'bigint') return value;
  throw new VeloxError('TYPE', 'Expected a number or bigint');
}

function integer(value: unknown): number {
  const n = Number(numeric(value));
  if (Number.isSafeInteger(n)) return n;
  throw new VeloxError('TYPE', 'Expected a safe integer');
}

function round(value: number): number {
  return value < 0 ? -Math.round(-value) : Math.round(value);
}

export function castValue(value: unknown, type: CastType): unknown {
  const input = typeof value === 'string' ? value.trim() : value;
  switch (type) {
    case 'boolean':
      if (typeof input === 'boolean') return input;
      if (typeof input === 'bigint' || typeof input === 'number') return input !== 0 && input !== 0n;
      if (typeof input === 'string') {
        if (/^(true|t|1)$/i.test(input)) return true;
        if (/^(false|f|0)$/i.test(input)) return false;
      }
      break;
    case 'bigint':
    case 'integer': {
      let n: bigint;
      if (typeof input === 'string' && /^[+-]?\d+$/.test(input)) n = BigInt(input);
      else if (typeof input === 'bigint' || typeof input === 'boolean') n = BigInt(input);
      else if (typeof input === 'number' && Number.isFinite(input)) n = BigInt(round(input));
      else if (Number.isNaN(input)) n = 0n;
      else break;
      if (type === 'integer' && BigInt.asIntN(32, n) === n) return Number(n);
      if (type === 'bigint' && BigInt.asIntN(64, n) === n) return n;
      break;
    }
    case 'double':
      if (typeof input === 'boolean' || typeof input === 'bigint' || typeof input === 'number')
        return Number(input);
      if (typeof input === 'string') {
        if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(input)) return Number(input);
        if (/^[+-]?inf(?:inity)?$/i.test(input)) return input[0] === '-' ? -Infinity : Infinity;
        if (/^[+-]?nan$/i.test(input)) return NaN;
      }
      break;
    case 'varchar':
      if (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'bigint' ||
        typeof value === 'boolean'
      )
        return String(value);
      if (value instanceof Date && Number.isFinite(+value)) return value.toISOString();
      break;
  }
  throw new VeloxError('TYPE', 'Cannot cast value to ' + type);
}

function arithmetic(op: 'plus' | 'minus' | 'multiply' | 'divide' | 'mod') {
  return (a: unknown, b: unknown) => {
    if (typeof a === 'number' && typeof b === 'number') {
      switch (op) {
        case 'plus':
          return a + b;
        case 'minus':
          return a - b;
        case 'multiply':
          return a * b;
        case 'divide':
          return a / b;
        case 'mod':
          return a % b;
      }
    }
    if (typeof a === 'bigint' && typeof b === 'bigint') {
      if ((op === 'divide' || op === 'mod') && b === 0n)
        throw new VeloxError('ARITHMETIC', 'Division by zero');
      switch (op) {
        case 'plus':
          return a + b;
        case 'minus':
          return a - b;
        case 'multiply':
          return a * b;
        case 'divide':
          return a / b;
        case 'mod':
          return a % b;
      }
    }
    throw new VeloxError('TYPE', op + ' requires two numbers or two bigints');
  };
}

function substr(value: unknown, start: unknown, count?: unknown): string {
  const chars = Array.from(text(value));
  const position = integer(start);
  const length = count === undefined ? chars.length : integer(count);
  if (position === 0 || Math.abs(position) > chars.length || length <= 0) return '';
  const offset = position > 0 ? position - 1 : chars.length + position;
  return chars.slice(offset, offset + length).join('');
}

function elementAt(container: unknown, key: unknown): unknown {
  if (Array.isArray(container)) {
    const index = integer(key);
    if (index === 0) throw new VeloxError('EXPRESSION', 'Array indices start at 1');
    return container.at(index > 0 ? index - 1 : index) ?? null;
  }
  if (container instanceof Map) {
    if (container.has(key)) return container.get(key) ?? null;
    if (typeof key === 'object') {
      for (const [k, value] of container) if (equalValues(k, key)) return value ?? null;
    }
    return null;
  }
  throw new VeloxError('TYPE', 'element_at expects an array or map');
}

function extreme(args: unknown[], direction: -1 | 1): unknown {
  return args.reduce((best, item) => (compareValues(item, best) * direction > 0 ? item : best));
}

type Definition = [min: number, max: number, invoke: (...args: unknown[]) => unknown];

// Ordinary scalar functions receive non-null arguments. Special forms manage
// their own row selection and null handling in the expression evaluator.
export const functions: Record<string, Definition> = {
  plus: [2, 2, arithmetic('plus')],
  minus: [2, 2, arithmetic('minus')],
  multiply: [2, 2, arithmetic('multiply')],
  divide: [2, 2, arithmetic('divide')],
  mod: [2, 2, arithmetic('mod')],
  abs: [
    1,
    1,
    (value) => {
      const n = numeric(value);
      return typeof n === 'number' ? Math.abs(n) : n < 0n ? -n : n;
    },
  ],
  negate: [1, 1, (value) => -numeric(value)],
  sqrt: [1, 1, (value) => Math.sqrt(Number(numeric(value)))],
  floor: [
    1,
    1,
    (value) => {
      const n = numeric(value);
      return typeof n === 'bigint' ? n : Math.floor(n);
    },
  ],
  ceil: [
    1,
    1,
    (value) => {
      const n = numeric(value);
      return typeof n === 'bigint' ? n : Math.ceil(n);
    },
  ],
  round: [
    1,
    1,
    (value) => {
      const n = numeric(value);
      return typeof n === 'bigint' ? n : round(n);
    },
  ],
  eq: [2, 2, equalValues],
  neq: [2, 2, (a, b) => !equalValues(a, b)],
  gt: [2, 2, (a, b) => compareValues(a, b) > 0],
  gte: [2, 2, (a, b) => compareValues(a, b) >= 0],
  lt: [2, 2, (a, b) => compareValues(a, b) < 0],
  lte: [2, 2, (a, b) => compareValues(a, b) <= 0],
  between: [3, 3, (x, lo, hi) => compareValues(x, lo) >= 0 && compareValues(x, hi) <= 0],
  greatest: [1, Infinity, (...args) => extreme(args, 1)],
  least: [1, Infinity, (...args) => extreme(args, -1)],
  not: [1, 1, (value) => !boolean(value)],
  lower: [1, 1, (value) => text(value).toLowerCase()],
  upper: [1, 1, (value) => text(value).toUpperCase()],
  length: [1, 1, (value) => (value instanceof Uint8Array ? value.length : Array.from(text(value)).length)],
  trim: [1, 1, (value) => text(value).trim()],
  concat: [2, Infinity, (...args) => args.map(text).join('')],
  starts_with: [2, 2, (x, y) => text(x).startsWith(text(y))],
  ends_with: [2, 2, (x, y) => text(x).endsWith(text(y))],
  substr: [2, 3, substr],
  replace: [
    3,
    3,
    (x, y, z) => {
      const replacement = text(z);
      const input = text(x),
        search = text(y);
      if (!search)
        return (
          replacement +
          Array.from(input)
            .map((c) => c + replacement)
            .join('')
        );
      return input.replaceAll(search, () => replacement);
    },
  ],
  split: [2, 2, (x, y) => (text(y) === '' ? Array.from(text(x)) : text(x).split(text(y)))],
  element_at: [2, 2, elementAt],
  cardinality: [
    1,
    1,
    (value) => {
      if (Array.isArray(value)) return value.length;
      if (value instanceof Map) return value.size;
      throw new VeloxError('TYPE', 'cardinality expects an array or map');
    },
  ],
  contains: [
    2,
    2,
    (values, item) => {
      if (!Array.isArray(values)) throw new VeloxError('TYPE', 'contains expects an array');
      if (values.some((value) => equalValues(value, item))) return true;
      return values.includes(null) ? null : false;
    },
  ],
};
