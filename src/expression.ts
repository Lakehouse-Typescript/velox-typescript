import { VeloxError } from './errors.js';
import { equalValues } from './keys.js';
import type { SortKey } from './order.js';
import { boolean, castValue, functions, type CastType, type CastTypes } from './scalars.js';
import {
  ConstantVector,
  DictionaryVector,
  FlatVector,
  RowIndices,
  type RowVector,
  type Vector,
} from './vector.js';

export type { CastType, CastTypes };
type Read = (row: number) => unknown;
type Bind = (children: Read[]) => Read;
type ExpressionNode =
  | { readonly kind: 'column'; readonly name: string }
  | { readonly kind: 'literal'; readonly value: unknown }
  | {
      readonly kind: 'call';
      readonly name: string;
      readonly args: readonly Expr[];
      readonly bind: Bind;
      readonly deterministic: boolean;
    };

type ValueOf<T> = T extends Expr<infer V> ? V : NonNullable<T>;
type Numeric<T> = T extends bigint ? bigint : T extends number ? number : number | bigint;
type NumericOperand = Expr | number | bigint | null;
type Condition = Expr | boolean | null;

function literalText(value: unknown): string {
  if (typeof value === 'string') return "'" + value.replaceAll("'", "''") + "'";
  if (typeof value === 'bigint') return value + 'n';
  if (value instanceof Map) return 'map(' + value.size + ')';
  if (value instanceof Uint8Array) return 'bytes(' + value.length + ')';
  if (value instanceof Date) return Number.isFinite(+value) ? value.toISOString() : 'Invalid Date';
  if (Array.isArray(value)) return 'array(' + value.length + ')';
  if (typeof value === 'object' && value !== null) return 'row(' + Object.keys(value).join(', ') + ')';
  return String(value);
}

/** A reusable column expression. Binding resolves column names before reading any rows. */
export class Expr<T = unknown> {
  constructor(readonly node: ExpressionNode) {
    Object.freeze(node);
    Object.freeze(this);
  }

  validate(names: readonly string[]): void {
    const seen = new Set<Expr>();
    function visit(expr: Expr): void {
      if (seen.has(expr)) return;
      seen.add(expr);
      const node = expr.node;
      if (node.kind === 'column' && !names.includes(node.name))
        throw new VeloxError('SCHEMA', `Unknown column "${node.name}"`);
      if (node.kind === 'call') node.args.forEach(visit);
    }
    visit(this);
  }

  evaluate(batch: RowVector): Vector<T> {
    return evaluateAll(batch, [this])[0] as Vector<T>;
  }

  toString(): string {
    // Name repeated calls so explaining a shared expression tree stays linear.
    const seen = new Set<Expr>();
    const shared = new Map<Expr, number>();
    function visit(expr: Expr): void {
      if (expr.node.kind !== 'call') return;
      if (seen.has(expr)) {
        if (!shared.has(expr)) shared.set(expr, shared.size + 1);
        return;
      }
      seen.add(expr);
      expr.node.args.forEach(visit);
    }
    function format(expr: Expr): string {
      const node = expr.node;
      if (node.kind === 'column')
        return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(node.name)
          ? node.name
          : '"' + node.name.replaceAll('"', '""') + '"';
      if (node.kind === 'literal') return literalText(node.value);
      const id = shared.get(expr);
      if (id && !seen.delete(expr)) return '#' + id;
      return (id ? '#' + id + '=' : '') + node.name + '(' + node.args.map(format).join(', ') + ')';
    }
    visit(this);
    return format(this);
  }

  eq(other: unknown): Expr<boolean> {
    return call('eq', this, other);
  }
  neq(other: unknown): Expr<boolean> {
    return call('neq', this, other);
  }
  lt(other: unknown): Expr<boolean> {
    return call('lt', this, other);
  }
  lte(other: unknown): Expr<boolean> {
    return call('lte', this, other);
  }
  gt(other: unknown): Expr<boolean> {
    return call('gt', this, other);
  }
  gte(other: unknown): Expr<boolean> {
    return call('gte', this, other);
  }
  between(low: unknown, high: unknown): Expr<boolean> {
    return call('between', this, low, high);
  }
  distinctFrom(other: unknown): Expr<boolean> {
    return call('distinct_from', this, other);
  }
  isNull(): Expr<boolean> {
    return call('is_null', this);
  }
  isNotNull(): Expr<boolean> {
    return call('is_not_null', this);
  }
  isIn(values: readonly unknown[]): Expr<boolean> {
    if (!Array.isArray(values) || !values.length)
      throw new VeloxError('INVALID_ARGUMENT', 'Expected a non-empty array of candidates');
    // Set uses the same equality as primitive keys, including NaN and signed zero.
    // Snapshot the input so later edits to the candidate list leave the plan stable.
    if (
      values.every(
        (value) => value == null || ['number', 'bigint', 'string', 'boolean'].includes(typeof value),
      )
    ) {
      const candidates = new Set(values);
      const miss = candidates.has(null) || candidates.has(undefined) ? null : false;
      return compute('in', [this, Array.from(candidates)], ([read]) => (row) => {
        const value = read(row);
        return value === null ? null : candidates.has(value) ? true : miss;
      });
    }
    return call('in', this, ...values);
  }
  and(other: Condition): Expr<boolean> {
    return call('and', this, other);
  }
  or(other: Condition): Expr<boolean> {
    return call('or', this, other);
  }
  not(): Expr<boolean> {
    return call('not', this);
  }
  add(other: NumericOperand): Expr<Numeric<T>> {
    return call('plus', this, other);
  }
  sub(other: NumericOperand): Expr<Numeric<T>> {
    return call('minus', this, other);
  }
  mul(other: NumericOperand): Expr<Numeric<T>> {
    return call('multiply', this, other);
  }
  div(other: NumericOperand): Expr<Numeric<T>> {
    return call('divide', this, other);
  }
  mod(other: NumericOperand): Expr<Numeric<T>> {
    return call('mod', this, other);
  }
  negate(): Expr<Numeric<T>> {
    return call('negate', this);
  }
  abs(): Expr<Numeric<T>> {
    return call('abs', this);
  }
  lower(): Expr<string> {
    return call('lower', this);
  }
  upper(): Expr<string> {
    return call('upper', this);
  }
  length(): Expr<number> {
    return call('length', this);
  }

  cast<K extends CastType>(type: K): Expr<CastTypes[K]> {
    return cast(this, type, false);
  }
  tryCast<K extends CastType>(type: K): Expr<CastTypes[K]> {
    return cast(this, type, true);
  }

  asc(nulls: SortKey['nulls'] = 'last'): SortKey {
    return { expr: this, direction: 'asc', nulls };
  }
  desc(nulls: SortKey['nulls'] = 'last'): SortKey {
    return { expr: this, direction: 'desc', nulls };
  }
}

export function col<T = unknown>(name: string): Expr<T> {
  if (typeof name !== 'string') throw new VeloxError('INVALID_ARGUMENT', 'Expected a column name');
  return new Expr({ kind: 'column', name });
}

export function lit<T>(value: T): Expr<NonNullable<T>> {
  return new Expr({ kind: 'literal', value: value ?? null });
}

function compute<T>(name: string, args: readonly unknown[], bind: Bind, deterministic = true): Expr<T> {
  const inputs = args.map((arg) => (arg instanceof Expr ? arg : lit(arg)));
  return new Expr({ kind: 'call', name, args: Object.freeze(inputs), bind, deterministic });
}

function cast<K extends CastType>(input: Expr, type: K, safe: boolean): Expr<CastTypes[K]> {
  if (!['integer', 'bigint', 'double', 'boolean', 'varchar'].includes(type))
    throw new VeloxError('INVALID_ARGUMENT', 'Unknown cast target ' + type);
  return compute(safe ? 'try_cast' : 'cast', [input, type], ([read]) => (row) => {
    const value = read(row);
    if (value === null) return null;
    try {
      return castValue(value, type);
    } catch (error) {
      if (safe && error instanceof VeloxError && error.code === 'TYPE') return null;
      throw error;
    }
  });
}

function isRowError(error: unknown): error is VeloxError {
  return (
    error instanceof VeloxError &&
    (error.code === 'EXPRESSION' || error.code === 'ARITHMETIC' || error.code === 'TYPE')
  );
}

// A decisive value masks an earlier row error as well as an unknown value.
function logical(decisive: boolean): Bind {
  return (inputs) => (row) => {
    let unknown = false;
    let failure: VeloxError | undefined;
    for (const read of inputs) {
      try {
        const value = boolean(read(row));
        if (value === decisive) return decisive;
        if (value === null) unknown = true;
      } catch (error) {
        if (!isRowError(error)) throw error;
        failure ??= error;
      }
    }
    if (failure) throw failure;
    return unknown ? null : !decisive;
  };
}

const special: Record<string, [min: number, max: number, bind: Bind]> = {
  and: [2, Infinity, logical(false)],
  or: [2, Infinity, logical(true)],
  if: [
    3,
    3,
    ([condition, yes, no]) =>
      (row) =>
        boolean(condition(row)) ? yes(row) : no(row),
  ],
  is_null: [
    1,
    1,
    ([arg]) =>
      (row) =>
        arg(row) === null,
  ],
  is_not_null: [
    1,
    1,
    ([arg]) =>
      (row) =>
        arg(row) !== null,
  ],
  distinct_from: [
    2,
    2,
    ([a, b]) =>
      (row) =>
        !equalValues(a(row), b(row)),
  ],
  nullif: [
    2,
    2,
    ([a, b]) =>
      (row) => {
        const value = a(row);
        return value === null || equalValues(value, b(row)) ? null : value;
      },
  ],
  coalesce: [
    1,
    Infinity,
    (inputs) => (row) => {
      for (const input of inputs) {
        const value = input(row);
        if (value !== null) return value;
      }
      return null;
    },
  ],
  in: [
    2,
    Infinity,
    ([first, ...rest]) =>
      (row) => {
        const value = first(row);
        if (value === null) return null;
        let missing = false;
        for (const input of rest) {
          const item = input(row);
          if (item === null) missing = true;
          else if (equalValues(value, item)) return true;
        }
        return missing ? null : false;
      },
  ],
  try: [
    1,
    1,
    ([arg]) =>
      (row) => {
        try {
          return arg(row);
        } catch (error) {
          if (isRowError(error)) return null;
          throw error;
        }
      },
  ],
};

function bindScalar(invoke: (...args: unknown[]) => unknown, strict: boolean): Bind {
  return (inputs) => {
    // Unary and binary operators make up most arithmetic and filter trees.
    if (strict && inputs.length === 1) {
      const [read] = inputs;
      return (row) => {
        const a = read(row);
        return a === null ? null : invoke(a);
      };
    }
    if (strict && inputs.length === 2) {
      const [left, right] = inputs;
      return (row) => {
        const a = left(row);
        if (a === null) return null;
        const b = right(row);
        return b === null ? null : invoke(a, b);
      };
    }
    return (row) => {
      const args = [];
      for (const read of inputs) {
        const value = read(row);
        if (strict && value === null) return null;
        args.push(value);
      }
      return invoke(...args);
    };
  };
}

/** Strings passed as function arguments are literals. Use col(name) to read a column. */
export function call(
  name: 'lower' | 'upper' | 'trim' | 'concat' | 'substr' | 'replace',
  ...args: unknown[]
): Expr<string>;
export function call(name: 'length' | 'cardinality' | 'sqrt', ...args: unknown[]): Expr<number>;
export function call(name: 'split', ...args: unknown[]): Expr<string[]>;
export function call(
  name:
    | 'eq'
    | 'neq'
    | 'lt'
    | 'lte'
    | 'gt'
    | 'gte'
    | 'between'
    | 'is_null'
    | 'is_not_null'
    | 'distinct_from'
    | 'and'
    | 'or'
    | 'not'
    | 'in'
    | 'starts_with'
    | 'ends_with'
    | 'contains',
  ...args: unknown[]
): Expr<boolean>;
export function call<T = unknown>(name: string, ...args: unknown[]): Expr<T>;
export function call<T = unknown>(name: string, ...args: unknown[]): Expr<T> {
  if (typeof name !== 'string') throw new VeloxError('INVALID_ARGUMENT', 'Expected a function name');
  const key = name.toLowerCase();
  const form = Object.hasOwn(special, key) ? special[key] : undefined;
  const fn = Object.hasOwn(functions, key) ? functions[key] : undefined;
  if (!form && !fn) throw new VeloxError('EXPRESSION', 'Unknown function ' + name);
  const [min, max] = form ?? fn!;
  if (args.length < min || args.length > max) {
    const expected = min === max ? String(min) : max === Infinity ? 'at least ' + min : min + ' to ' + max;
    throw new VeloxError('INVALID_ARGUMENT', `${name} expects ${expected} arguments, got ${args.length}`);
  }
  return compute(key, args, form ? form[2] : bindScalar(fn![2], true));
}

export function ifElse<A, B>(condition: Condition, yes: A, no: B): Expr<ValueOf<A | B>> {
  return call('if', condition, yes, no);
}

export function coalesce<A extends readonly unknown[]>(...args: A): Expr<ValueOf<A[number]>> {
  return call('coalesce', ...args);
}

export function tryExpr<T>(input: Expr<T>): Expr<T> {
  return call('try', input);
}

export interface ScalarOptions {
  readonly nullHandling?: 'propagate' | 'call';
  /** Allow the engine to evaluate once per constant or shared dictionary index. */
  readonly deterministic?: boolean;
}

/** Build a local scalar function. The returned builder has no global registry or name conflicts. */
export function scalar<A extends unknown[], T>(
  name: string,
  fn: (...args: A) => T,
  options: ScalarOptions = {},
) {
  if (typeof name !== 'string' || !name || typeof fn !== 'function')
    throw new VeloxError('INVALID_ARGUMENT', 'Expected a scalar function name and implementation');
  const { nullHandling = 'propagate', deterministic = false } = options;
  if (nullHandling !== 'propagate' && nullHandling !== 'call')
    throw new VeloxError('INVALID_ARGUMENT', 'Invalid null handling');
  const bind = bindScalar((...args) => {
    try {
      const result = fn(...(args as A));
      if (result instanceof Promise) {
        void result.catch(() => {});
        throw new VeloxError('INVALID_ARGUMENT', 'Scalar functions must be synchronous');
      }
      return result ?? null;
    } catch (error) {
      if (error instanceof VeloxError) throw error;
      throw new VeloxError('EXPRESSION', 'Scalar function ' + name + ' failed', error);
    }
  }, nullHandling === 'propagate');
  return (...args: { [K in keyof A]: A[K] | Expr | null }): Expr<NonNullable<T>> =>
    compute(name, args, bind, deterministic);
}

function memoize(read: Read): Read {
  let last = -1;
  let value: unknown;
  let failure: VeloxError | undefined;
  return (row) => {
    if (row !== last) {
      failure = undefined;
      try {
        value = read(row);
      } catch (error) {
        if (!isRowError(error)) throw error;
        failure = error;
      }
      last = row;
    }
    if (failure) throw failure;
    return value;
  };
}

// A constant input is compatible with any dictionary. Other columns can
// share a result mapping only when they use the exact same gather operation.
type Mapping = 'constant' | RowIndices | undefined;
interface Bound {
  read: Read;
  mapping: Mapping;
}

function sharedMapping(inputs: Bound[]): Mapping {
  let mapping: Mapping = 'constant';
  for (const input of inputs) {
    if (input.mapping === 'constant') continue;
    if (mapping !== 'constant' && mapping !== input.mapping) return undefined;
    mapping = input.mapping;
  }
  return mapping;
}

function outputVector(values: unknown[], mapping: Mapping, length: number): Vector {
  if (mapping === 'constant') return new ConstantVector(values[0], length);
  if (!mapping) return new FlatVector(values);

  // Null dictionary indices can produce values for is_null, coalesce and IF.
  // Give those rows one extra dictionary slot only when they need it.
  if (values[mapping.sourceLength] != null) {
    const indices = new Uint32Array(length);
    for (let i = 0; i < length; i++) indices[i] = mapping.get(i) ?? mapping.sourceLength;
    return new DictionaryVector(new FlatVector(values), indices);
  }
  values.length = mapping.sourceLength;
  return new DictionaryVector(new FlatVector(values), mapping);
}

/** Evaluate a set of expressions together. Sharing an expression object reuses its result within each row. */
export function evaluateAll(batch: RowVector, expressions: readonly Expr[]): Vector[] {
  const bound = new Map<Expr, Bound>();
  function bind(expr: Expr): Bound {
    const previous = bound.get(expr);
    if (previous) return previous;
    const node = expr.node;
    let result: Bound;
    if (node.kind === 'literal') result = { read: () => node.value, mapping: 'constant' };
    else if (node.kind === 'column') {
      const vector = batch.column(node.name);
      const mapping =
        vector instanceof ConstantVector
          ? 'constant'
          : vector instanceof DictionaryVector && vector.base.length < batch.length
            ? vector.indices
            : undefined;
      result = { read: (row) => vector.get(row), mapping };
    } else {
      const inputs = node.args.map(bind);
      result = {
        read: memoize(node.bind(inputs.map((input) => input.read))),
        mapping: node.deterministic ? sharedMapping(inputs) : undefined,
      };
    }
    bound.set(expr, result);
    return result;
  }

  const results: Vector[] = [];
  const computed: (Bound & { index: number; values: unknown[] })[] = [];
  expressions.forEach((expr, index) => {
    if (!(expr instanceof Expr)) throw new VeloxError('INVALID_ARGUMENT', 'Expected an expression');
    const node = expr.node;
    if (node.kind === 'literal') results[index] = new ConstantVector(node.value, batch.length);
    else if (node.kind === 'column') results[index] = batch.column(node.name);
    else {
      const { read, mapping } = bind(expr);
      const size = mapping === 'constant' ? 1 : mapping ? mapping.sourceLength : batch.length;
      computed.push({ index, read, mapping, values: new Array(size) });
    }
  });

  const rows = computed.every((c) => c.mapping === 'constant') ? Math.min(1, batch.length) : batch.length;
  for (let row = 0; row < rows; row++) {
    for (const { read, mapping, values } of computed) {
      const slot = mapping === 'constant' ? 0 : mapping ? (mapping.get(row) ?? mapping.sourceLength) : row;
      if (mapping && values[slot] !== undefined) continue;
      try {
        values[slot] = read(row);
      } catch (error) {
        if (!isRowError(error)) throw error;
        throw new VeloxError(error.code, `${error.message} at row ${row}`, error);
      }
    }
  }
  for (const { index, values, mapping } of computed)
    results[index] = outputVector(values, mapping, batch.length);
  return results;
}
