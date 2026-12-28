import { VeloxError } from './errors.js';
import type { ExecutionContext } from './execution.js';
import { col, evaluateAll, Expr, ifElse } from './expression.js';
import { compareValues, keyOf } from './keys.js';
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
type AggregateKind = keyof typeof arity;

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
  private readonly seen?: Set<string>;
  private readonly values?: unknown[];
  private readonly retain?: () => void;
  private count = 0;
  private value: unknown = null;
  private best: unknown = null;
  private numericType?: 'number' | 'bigint';
  private sum = 0;
  private correction = 0;
  private integer = 0n;
  private mean = 0;
  private m2 = 0;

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

    const x = args.length ? args[0].get(row) : true;
    const key = args.length === 2 ? args[1].get(row) : x;
    if (key == null && this.kind !== 'arrayAgg') return;
    if (this.seen) {
      const id = keyOf(args.length === 2 ? [x, key] : [x]);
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
    if (this.kind === 'sum' || this.kind === 'avg') {
      if (typeof x === 'bigint') {
        this.integer += x;
        return;
      }
      this.addNumber(x);
      return;
    }
    // Center bigint inputs before conversion to keep adjacent large integers distinct.
    if (typeof x === 'bigint' && this.count === 1) this.integer = x;
    const y = typeof x === 'bigint' ? Number(x - this.integer) : x;
    const delta = y - this.mean;
    this.mean += delta / this.count;
    this.m2 += delta * (y - this.mean);
  }

  private addNumber(x: number): void {
    // Neumaier compensation keeps small terms through large cancellations.
    const total = this.sum + x;
    if (Number.isFinite(total)) {
      this.correction += Math.abs(this.sum) >= Math.abs(x) ? this.sum - total + x : x - total + this.sum;
    } else {
      this.correction = 0;
    }
    this.sum = total;
  }

  // Merge adjacent summaries in input order. Callers retain the leftmost
  // candidate on ties and keep DISTINCT and collection states separate.
  append(next: AggregateState): void {
    if (next.count === 0) return;
    if (this.count === 0) {
      Object.assign(this, next);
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
        if (this.numericType === 'bigint') this.integer += next.integer;
        else {
          this.addNumber(next.sum);
          this.addNumber(next.correction);
        }
        break;
      case 'boolAnd':
      case 'boolOr':
        if (next.value === (this.kind === 'boolOr')) this.value = next.value;
        break;
      case 'variance':
      case 'variancePop':
      case 'stddev':
      case 'stddevPop': {
        const delta = Number(next.integer - this.integer) + next.mean - this.mean;
        this.m2 += next.m2 + (delta * delta * this.count * next.count) / n;
        this.mean += (delta * next.count) / n;
        break;
      }
    }
    this.count = n;
  }

  result(): unknown {
    if (this.kind === 'count' || this.kind === 'countIf') return this.count;
    if (this.count === 0) return null;
    switch (this.kind) {
      case 'arrayAgg':
        return this.values!.slice();
      case 'sum':
        return this.numericType === 'bigint' ? this.integer : this.sum + this.correction;
      case 'avg': {
        if (this.numericType === 'number') return (this.sum + this.correction) / this.count;
        const n = BigInt(this.count);
        return Number(this.integer / n) + Number(this.integer % n) / this.count;
      }
      case 'variance':
      case 'variancePop':
      case 'stddev':
      case 'stddevPop': {
        const divisor = this.kind.endsWith('Pop') ? this.count : this.count - 1;
        if (divisor === 0) return null;
        const variance = this.m2 / divisor;
        return this.kind.startsWith('stddev') ? Math.sqrt(variance) : variance;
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
  const groups = new Map<string, Group>();
  let retained = 0;
  function retain() {
    context.reserve(++retained);
  }
  function create(id: string, values: unknown[]): Group {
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
      if (!group) {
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
