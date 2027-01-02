import { VeloxError } from './errors.js';
import type { Vector } from './vector.js';

// Tags distinguish e.g. the string "1", a number and a bigint. Length prefixes
// let strings contain any delimiter, including those used by the encoding.
function part(value: string): string {
  return value.length + ':' + value;
}

function encode(value: unknown, seen?: Set<object>): string {
  if (value == null) return 'n';
  switch (typeof value) {
    case 'boolean':
      return value ? 't' : 'f';
    case 'string':
      return 's' + part(value);
    case 'bigint':
      return 'i' + value + ';';
    case 'number':
      return 'd' + value + ';';
    case 'object':
      break;
    default:
      throw new VeloxError('TYPE', 'Unsupported key type: ' + typeof value);
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new VeloxError('TYPE', 'Invalid date in key');
    return 'D' + value.getTime() + ';';
  }
  if (value instanceof Uint8Array) return 'b' + part(Buffer.from(value).toString('base64'));
  seen ??= new Set<object>();
  if (seen.has(value)) throw new VeloxError('TYPE', 'Cyclic value in key');
  seen.add(value);
  let key: string;
  if (Array.isArray(value)) {
    key = '[' + Array.from(value, (x) => encode(x, seen)).join('') + ']';
  } else if (value instanceof Map) {
    const pairs = Array.from(value, ([k, v]) => encode(k, seen) + encode(v, seen));
    key = 'm{' + pairs.sort().join('') + '}';
  } else if (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) {
    const row = value as Record<string, unknown>;
    key =
      '{' +
      Object.keys(row)
        .sort()
        .map((k) => part(k) + encode(row[k], seen))
        .join('') +
      '}';
  } else {
    throw new VeloxError('TYPE', 'Expected a primitive, date, bytes, array, map or row in key');
  }
  seen.delete(value);
  return key;
}

// Reserve a leading NUL for structural keys. Ordinary strings can go straight
// into the hash table, and doubling a leading NUL keeps every string distinct.
export type HashKey = number | bigint | boolean | string | null;

export function singleKey(value: unknown): HashKey {
  if (value == null) return null;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return value;
  if (typeof value === 'string') return value.charCodeAt(0) === 0 ? '\0' + value : value;
  return '\0' + encode(value);
}

export function rowKey(columns: readonly Vector[], row: number, rejectNull = false): HashKey {
  if (columns.length === 1) return singleKey(columns[0].get(row));
  const values = columns.map((column) => column.get(row));
  return rejectNull && values.includes(null) ? null : keyOf(values);
}

export function keyOf(values: readonly unknown[]): string {
  let key = '';
  for (const value of values) key += encode(value);
  return key;
}

export function equalValues(a: unknown, b: unknown): boolean {
  if (a === b || (a == null && b == null)) return true;
  if (typeof a !== typeof b) return false;
  if (typeof a === 'number') return Number.isNaN(a) && Number.isNaN(b);
  if (typeof a === 'object' && a != null && b != null) return keyOf([a]) === keyOf([b]);
  return false;
}

// Unicode scalar order matches binary UTF-8 collation, including non-BMP text.
function compareStrings(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(i)!;
    if (x !== y) return x < y ? -1 : 1;
    if (x > 0xffff) i++;
  }
  return Math.sign(a.length - b.length);
}

export function compareValues(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a)) return Number.isNaN(b) ? 0 : 1;
    if (Number.isNaN(b)) return -1;
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (typeof a === 'string' && typeof b === 'string') return compareStrings(a, b);
  if ((typeof a === 'bigint' && typeof b === 'bigint') || (typeof a === 'boolean' && typeof b === 'boolean'))
    return a === b ? 0 : a < b ? -1 : 1;
  if (a instanceof Date && b instanceof Date && Number.isFinite(+a) && Number.isFinite(+b))
    return Math.sign(+a - +b);
  if (a instanceof Uint8Array && b instanceof Uint8Array) return Buffer.compare(a, b);
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const order =
        a[i] == null || b[i] == null
          ? Number(a[i] == null) - Number(b[i] == null)
          : compareValues(a[i], b[i]);
      if (order) return order;
    }
    return Math.sign(a.length - b.length);
  }
  throw new VeloxError('TYPE', 'Ordering requires two comparable values of the same type');
}
