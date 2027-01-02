import { VeloxError } from './errors.js';
import type { ExecutionContext } from './execution.js';
import { col, evaluateAll, Expr, ifElse } from './expression.js';
import { compareValues, keyOf, singleKey, type HashKey } from './keys.js';
import { NumericTotals } from './numeric.js';
import { RowVector, type Vector } from './vector.js';

export type AggregateInput<T = unknown> = string | Expr<T>;

const arity = {
  count: 1,
  countIf: 1,
  sum: 1,
  avg: 1,
  min: 1,
  max: 1,
  minBy: 2,
  maxBy: 2,
  arbitrary: 1,
  boolAnd: 1,
  boolOr: 1,
  arrayAgg: 1,
  variance: 1,
  variancePop: 1,
  stddev: 1,
  stddevPop: 1,
};
export type AggregateKind = keyof typeof arity;

declare const resultType: unique symbol;

export function asExpression<T>(input: AggregateInput<T>): Expr<T> {
  if (typeof input === 'string') return col<T>(input);
  if (!(input instanceof Expr))
    throw new VeloxError('INVALID_ARGUMENT', 'Expected a column name or expression');
  return input;
}

export class Aggregate<T = unknown> {
  declare readonly [resultType]: T;
  readonly kind: AggregateKind;
  readonly args: readonly Expr[];
  readonly predicate?: Expr;
  readonly isDistinct: boolean;

  constructor(kind: AggregateKind, args: readonly Expr[], predicate?: Expr, distinct = false) {
    if (
      !Object.hasOwn(arity, kind) ||
      !Array.isArray(args) ||
      (args.length !== arity[kind] && !(kind === 'count' && args.length === 0 && !distinct)) ||
      !Array.from(args).every((arg) => arg instanceof Expr) ||
      (predicate !== undefined && !(predicate instanceof Expr))
    ) {
      throw new VeloxError('INVALID_ARGUMENT', 'Invalid aggregate arguments for ' + kind);
    }
    this.kind = kind;
    this.args = Object.freeze([...args]);
    this.predicate = predicate;
    this.isDistinct = distinct;
    Object.freeze(this);
  }

  distinct(): Aggregate<T> {
    if (!this.args.length) throw new VeloxError('INVALID_ARGUMENT', 'DISTINCT needs an input expression');
    return new Aggregate(this.kind, this.args, this.predicate, true);
  }

  filter(condition: AggregateInput): Aggregate<T> {
    if (this.predicate)
      throw new VeloxError('INVALID_ARGUMENT', 'Combine aggregate conditions in one filter');
    return new Aggregate(this.kind, this.args, asExpression(condition), this.isDistinct);
  }
}

type SumResult<T> =
  NonNullable<T> extends bigint ? bigint : NonNullable<T> extends number ? number : number | bigint;

function single<T>(kind: AggregateKind, arg: AggregateInput): Aggregate<T> {
  return new Aggregate(kind, [asExpression(arg)]);
}

export const agg = Object.freeze({
  count: (x?: AggregateInput) => new Aggregate<number>('count', x === undefined ? [] : [asExpression(x)]),
  countIf: (x: AggregateInput) => single<number>('countIf', x),
  countDistinct: (x: AggregateInput) => single<number>('count', x).distinct(),
  sum: <T>(x: AggregateInput<T>) => single<SumResult<T> | null>('sum', x),
  avg: (x: AggregateInput) => single<number | null>('avg', x),
  min: <T>(x: AggregateInput<T>) => single<T | null>('min', x),
  max: <T>(x: AggregateInput<T>) => single<T | null>('max', x),
  minBy: <T>(x: AggregateInput<T>, key: AggregateInput) =>
    new Aggregate<T | null>('minBy', [asExpression(x), asExpression(key)]),
  maxBy: <T>(x: AggregateInput<T>, key: AggregateInput) =>
    new Aggregate<T | null>('maxBy', [asExpression(x), asExpression(key)]),
  arbitrary: <T>(x: AggregateInput<T>) => single<T | null>('arbitrary', x),
  boolAnd: (x: AggregateInput) => single<boolean | null>('boolAnd', x),
  boolOr: (x: AggregateInput) => single<boolean | null>('boolOr', x),
  arrayAgg: <T>(x: AggregateInput<T>) => single<(T | null)[] | null>('arrayAgg', x),
  variance: (x: AggregateInput) => single<number | null>('variance', x),
  variancePop: (x: AggregateInput) => single<number | null>('variancePop', x),
  stddev: (x: AggregateInput) => single<number | null>('stddev', x),
  stddevPop: (x: AggregateInput) => single<number | null>('stddevPop', x),
});

export function validateAggregates(
  names: readonly string[],
  measures: Readonly<Record<string, Aggregate>>,
): void {
  for (const [name, measure] of Object.entries(measures)) {
    if (!(measure instanceof Aggregate))
      throw new VeloxError('INVALID_ARGUMENT', 'Expected an aggregate for ' + name);
    measure.predicate?.validate(names);
    for (const arg of measure.args) arg.validate(names);
  }
}

export interface BoundAggregate {
  readonly measure: Aggregate;
  readonly args: Vector[];
  readonly mask?: Vector;
}

export function bindAggregates(batch: RowVector, measures: readonly Aggregate[]): BoundAggregate[] {
  const expressions: Expr[] = [];
  for (const { args, predicate } of measures) {
    if (predicate) expressions.push(predicate);
    for (const arg of args) expressions.push(predicate ? ifElse(predicate, arg, null) : arg);
  }
  const vectors = evaluateAll(batch, expressions);
  let offset = 0;
  return measures.map((measure) => ({
    measure,
    mask: measure.predicate ? vectors[offset++] : undefined,
    args: measure.args.map(() => vectors[offset++]),
  }));
}

function requireBoolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new VeloxError('TYPE', name + ' requires a boolean');
  return value;
}

// Scalar states keep one accumulator per group. Only DISTINCT and arrayAgg
// retain entries as the group grows.
export class AggregateState {
  private readonly kind: AggregateKind;
  private readonly seen?: Set<HashKey>;
  private readonly values?: unknown[];
  private readonly retain?: () => void;
  private count = 0;
  private value: unknown = null;
  private best: unknown = null;
  private numericType?: 'number' | 'bigint';
  private totals?: NumericTotals;

  constructor(measure: Aggregate, retain?: () => void) {
    this.kind = measure.kind;
    this.retain = retain;
    if (measure.isDistinct) this.seen = new Set();
    if (this.kind === 'arrayAgg') this.values = [];
  }

  add({ args, mask }: BoundAggregate, row: number): void {
    if (mask) {
      const selected = mask.get(row);
      if (selected == null || !requireBoolean(selected, 'Aggregate filter')) return;
    }

    if (!args.length) {
      this.count++;
      return;
    }
    const x = args[0].get(row);
    const key = args.length === 2 ? args[1].get(row) : x;
    if (key == null && this.kind !== 'arrayAgg') return;
    if (this.seen) {
      const id = args.length === 2 ? keyOf([x, key]) : singleKey(x);
      if (this.seen.has(id)) return;
      this.retain?.();
      this.seen.add(id);
    }
    if (this.kind === 'countIf' && !requireBoolean(x, this.kind)) return;
    this.count++;
    switch (this.kind) {
      case 'count':
      case 'countIf':
        return;
      case 'arrayAgg':
        if (!this.seen) this.retain?.();
        this.values!.push(x);
        return;
      case 'arbitrary':
        if (this.count === 1) this.value = x;
        return;
      case 'boolAnd':
      case 'boolOr': {
        const flag = requireBoolean(x, this.kind);
        if (this.count === 1 || flag === (this.kind === 'boolOr')) this.value = flag;
        return;
      }
      case 'max':
      case 'min':
      case 'maxBy':
      case 'minBy': {
        const direction = this.kind === 'min' || this.kind === 'minBy' ? -1 : 1;
        if (this.count === 1 || compareValues(key, this.best) * direction > 0) {
          this.best = key;
          this.value = x;
        }
        return;
      }
      default:
        this.addNumeric(x);
    }
  }

  private addNumeric(x: unknown): void {
    if (typeof x !== 'number' && typeof x !== 'bigint')
      throw new VeloxError('TYPE', this.kind + ' requires a number or bigint');
    if (this.numericType && typeof x !== this.numericType)
      throw new VeloxError('TYPE', this.kind + ' requires a consistent numeric type');
    this.numericType = typeof x === 'number' ? 'number' : 'bigint';
    this.totals ??= new NumericTotals();
    this.totals.add(x, this.kind !== 'sum' && this.kind !== 'avg');
  }

  // Merge adjacent summaries in input order. Callers retain the leftmost
  // candidate on ties and keep DISTINCT and collection states separate.
  append(next: AggregateState): void {
    if (next.count === 0) return;
    if (this.count === 0) {
      Object.assign(this, next);
      this.totals = next.totals?.copy();
      return;
    }
    if (this.numericType !== next.numericType)
      throw new VeloxError('TYPE', this.kind + ' requires a consistent numeric type');
    const n = this.count + next.count;
    switch (this.kind) {
      case 'min':
      case 'minBy':
      case 'max':
      case 'maxBy': {
        const direction = this.kind === 'min' || this.kind === 'minBy' ? -1 : 1;
        if (compareValues(next.best, this.best) * direction > 0) {
          this.best = next.best;
          this.value = next.value;
        }
        break;
      }
      case 'sum':
      case 'avg':
      case 'variance':
      case 'variancePop':
      case 'stddev':
      case 'stddevPop':
        this.totals!.append(next.totals!);
        break;
      case 'boolAnd':
      case 'boolOr':
        if (next.value === (this.kind === 'boolOr')) this.value = next.value;
        break;
    }
    this.count = n;
  }

  result(): unknown {
    if (this.kind === 'count' || this.kind === 'countIf') return this.count;
    if (this.count === 0) return null;
    switch (this.kind) {
      case 'arrayAgg':
        return this.values!.slice();
      case 'sum': {
        const total = this.totals!.total();
        return this.numericType === 'bigint' ? total : Number(total);
      }
      case 'avg':
        return this.totals!.average(this.count);
      case 'variance':
      case 'variancePop':
      case 'stddev':
      case 'stddevPop': {
        const divisor = this.kind.endsWith('Pop') ? this.count : this.count - 1;
        if (divisor === 0) return null;
        return this.totals!.dispersion(this.count, divisor, this.kind.startsWith('stddev'));
      }
      default:
        return this.value;
    }
  }
}

interface Group {
  readonly keys: readonly unknown[];
  readonly states: readonly AggregateState[];
}

export async function* aggregateBatches(
  input: AsyncIterable<RowVector>,
  keys: readonly string[],
  measures: Readonly<Record<string, Aggregate>>,
  context: ExecutionContext,
): AsyncIterable<RowVector> {
  const functions = Object.values(measures);
  const groups = new Map<HashKey, Group>();
  let retained = 0;
  function retain() {
    context.reserve(++retained);
  }
  function create(id: HashKey, values: unknown[]): Group {
    retain();
    const group = { keys: values, states: functions.map((m) => new AggregateState(m, retain)) };
    groups.set(id, group);
    return group;
  }

  const global = keys.length === 0 ? create('', []) : undefined;
  for await (const batch of input) {
    const columns = keys.map((key) => batch.column(key));
    const bound = bindAggregates(batch, functions);
    for (let row = 0; row < batch.length; row++) {
      if ((row & 1023) === 0) context.check();
      let group = global;
      if (!group && columns.length === 1) {
        const value = columns[0].get(row);
        const id = singleKey(value);
        group = groups.get(id) ?? create(id, [value]);
      } else if (!group) {
        const values = columns.map((column) => column.get(row));
        const id = keyOf(values);
        group = groups.get(id) ?? create(id, values);
      }
      for (let i = 0; i < bound.length; i++) group.states[i].add(bound[i], row);
    }
  }

  const names = [...keys, ...Object.keys(measures)];
  let output: unknown[][] = names.map(() => []);
  let size = 0;
  function flush() {
    const batch = new RowVector(Object.fromEntries(names.map((name, i) => [name, output[i]])), size);
    output = names.map(() => []);
    size = 0;
    return batch;
  }
  for (const group of groups.values()) {
    if ((size & 1023) === 0) context.check();
    for (let i = 0; i < keys.length; i++) output[i].push(group.keys[i]);
    for (let i = 0; i < functions.length; i++) output[keys.length + i].push(group.states[i].result());
    if (++size === context.batchSize) yield flush();
  }
  if (size) yield flush();
}
