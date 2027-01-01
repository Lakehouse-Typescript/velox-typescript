import {
  Aggregate,
  AggregateState,
  asExpression,
  bindAggregates,
  validateAggregates,
  type AggregateInput,
  type BoundAggregate,
} from './aggregate.js';
import { checkInteger, VeloxError } from './errors.js';
import { requireFields, type ExecutionContext } from './execution.js';
import { evaluateAll, Expr } from './expression.js';
import { keyOf } from './keys.js';
import { normalizeOrder, rowComparator, type SortKey } from './order.js';
import { RowVector, type Vector } from './vector.js';

export interface WindowFrame {
  readonly type: 'rows' | 'range';
  /** Negative offsets precede the current row. The start and end are inclusive. */
  readonly start: number | 'unbounded';
  readonly end?: number | 'unbounded';
}

export interface WindowSpec {
  readonly partitionBy?: readonly string[];
  readonly orderBy?: readonly (string | SortKey)[];
  readonly frame?: WindowFrame;
}

const takesValue = {
  rowNumber: false,
  rank: false,
  denseRank: false,
  percentRank: false,
  cumeDist: false,
  ntile: false,
  lag: true,
  lead: true,
  firstValue: true,
  lastValue: true,
  nthValue: true,
};
export type WindowKind = keyof typeof takesValue;
export type WindowOffset = number | bigint | null | Expr;

function normalizeOffset(kind: WindowKind, value: unknown): number | null {
  if (value === null && (kind === 'lag' || kind === 'lead' || kind === 'nthValue')) return null;
  // Batch lengths fit in uint32, so every larger bigint is out of range.
  const offset = typeof value === 'bigint' ? Number(value > 0xffffffffn ? 0xffffffffn : value) : value;
  if (typeof offset !== 'number')
    throw new VeloxError('INVALID_ARGUMENT', kind + ' requires an integer offset');
  checkInteger(offset, kind + ' offset', kind === 'lag' || kind === 'lead' ? 0 : 1);
  return offset;
}

declare const resultType: unique symbol;

export class WindowFunction<T = unknown> {
  declare readonly [resultType]: T;
  readonly kind: WindowKind;
  readonly expr?: Expr;
  readonly offset: number | null | Expr;
  readonly fallback: unknown;
  readonly skipNulls: boolean;

  constructor(
    kind: WindowKind,
    expr?: Expr,
    offset?: WindowOffset,
    fallback: unknown = null,
    skipNulls = false,
  ) {
    if (
      !Object.hasOwn(takesValue, kind) ||
      (takesValue[kind] ? !(expr instanceof Expr) : expr !== undefined) ||
      (skipNulls && !takesValue[kind])
    ) {
      throw new VeloxError('INVALID_ARGUMENT', 'Invalid arguments for window function ' + kind);
    }
    if (offset === undefined && kind !== 'ntile' && kind !== 'nthValue') offset = 1;
    if (offset instanceof Expr && kind !== 'lag' && kind !== 'lead' && kind !== 'nthValue')
      throw new VeloxError('INVALID_ARGUMENT', kind + ' requires a constant offset');
    this.kind = kind;
    this.expr = expr;
    this.offset = offset instanceof Expr ? offset : normalizeOffset(kind, offset);
    this.fallback = fallback;
    this.skipNulls = skipNulls;
    Object.freeze(this);
  }

  ignoreNulls(): WindowFunction<T> {
    if (!this.expr) throw new VeloxError('INVALID_ARGUMENT', 'IGNORE NULLS requires a value function');
    return new WindowFunction(this.kind, this.expr, this.offset, this.fallback, true);
  }
}

export const win = Object.freeze({
  rowNumber: () => new WindowFunction<number>('rowNumber'),
  rank: () => new WindowFunction<number>('rank'),
  denseRank: () => new WindowFunction<number>('denseRank'),
  percentRank: () => new WindowFunction<number>('percentRank'),
  cumeDist: () => new WindowFunction<number>('cumeDist'),
  ntile: (n: number) => new WindowFunction<number>('ntile', undefined, n),
  lag: <T>(
    x: AggregateInput<T>,
    offset: WindowOffset = 1,
    fallback: NoInfer<T> | Expr<NoInfer<T>> | null = null,
  ) => new WindowFunction<T | null>('lag', asExpression(x), offset, fallback),
  lead: <T>(
    x: AggregateInput<T>,
    offset: WindowOffset = 1,
    fallback: NoInfer<T> | Expr<NoInfer<T>> | null = null,
  ) => new WindowFunction<T | null>('lead', asExpression(x), offset, fallback),
  firstValue: <T>(x: AggregateInput<T>) => new WindowFunction<T | null>('firstValue', asExpression(x)),
  lastValue: <T>(x: AggregateInput<T>) => new WindowFunction<T | null>('lastValue', asExpression(x)),
  nthValue: <T>(x: AggregateInput<T>, n: WindowOffset) =>
    new WindowFunction<T | null>('nthValue', asExpression(x), n),
});

type Measures = Readonly<Record<string, WindowFunction | Aggregate>>;
const defaultFrame: WindowFrame = { type: 'range', start: 'unbounded', end: 0 };

export function validateWindow(names: readonly string[], spec: WindowSpec, measures: Measures): void {
  requireFields(names, spec.partitionBy ?? []);
  for (const key of normalizeOrder(spec.orderBy ?? [])) key.expr.validate(names);
  const frame = spec.frame ?? defaultFrame;
  if (frame.type !== 'rows' && frame.type !== 'range')
    throw new VeloxError('INVALID_ARGUMENT', 'Expected a rows or range frame');
  const { start, end = 0 } = frame;
  for (const bound of [start, end]) {
    if (bound !== 'unbounded' && (!Number.isSafeInteger(bound) || (frame.type === 'range' && bound !== 0)))
      throw new VeloxError('INVALID_ARGUMENT', 'Use integer offsets for ROWS and 0 or unbounded for RANGE');
  }
  if (start !== 'unbounded' && end !== 'unbounded' && Math.sign(start) > Math.sign(end))
    throw new VeloxError('INVALID_ARGUMENT', 'Window frame starts after its end');
  for (const [name, fn] of Object.entries(measures)) {
    if (fn instanceof Aggregate) validateAggregates(names, { [name]: fn });
    else if (fn instanceof WindowFunction) {
      fn.expr?.validate(names);
      if (fn.offset instanceof Expr) fn.offset.validate(names);
      if (fn.fallback instanceof Expr) fn.fallback.validate(names);
    } else throw new VeloxError('INVALID_ARGUMENT', 'Expected a window function or aggregate for ' + name);
  }
}

function partitions(
  batch: RowVector,
  names: readonly string[],
  context: ExecutionContext,
): Iterable<number[]> {
  if (!names.length) return [Array.from({ length: batch.length }, (_, i) => i)];
  const columns = names.map((name) => batch.column(name));
  const groups = new Map<string, number[]>();
  for (let i = 0; i < batch.length; i++) {
    if ((i & 1023) === 0) context.check();
    const key = keyOf(columns.map((column) => column.get(i)));
    const group = groups.get(key);
    if (group) group.push(i);
    else groups.set(key, [i]);
  }
  return groups.values();
}

// Prefix counts let offsets skip nulls in constant time, even through long gaps.
function nullIndex(rows: readonly number[], vector: Vector) {
  const counts = new Uint32Array(rows.length + 1);
  const positions: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (!vector.isNullAt(rows[i])) positions.push(i);
    counts[i + 1] = positions.length;
  }
  return { counts, positions };
}

function tile(position: number, size: number, buckets: number): number {
  const width = Math.floor(size / buckets);
  const large = size % buckets;
  const boundary = large * (width + 1);
  return position < boundary
    ? 1 + Math.floor(position / (width + 1))
    : large + 1 + Math.floor((position - boundary) / width);
}

type EvaluateRow = (
  position: number,
  firstPeer: number,
  afterPeers: number,
  rank: number,
  begin: number,
  end: number,
) => unknown;

function windowEvaluator(
  fn: WindowFunction,
  inputs: ReadonlyMap<Expr, Vector>,
  rows: readonly number[],
  missing: number[],
): EvaluateRow {
  const size = rows.length;
  const vector = fn.expr && inputs.get(fn.expr);
  const index = fn.skipNulls ? nullIndex(rows, vector!) : undefined;
  const offset = fn.offset;
  const offsets = offset instanceof Expr ? inputs.get(offset) : undefined;
  const offsetAt = (i: number) =>
    offset instanceof Expr ? normalizeOffset(fn.kind, offsets!.get(rows[i])) : offset;
  switch (fn.kind) {
    case 'rowNumber':
      return (i) => i + 1;
    case 'rank':
      return (_, first) => first + 1;
    case 'denseRank':
      return (_i, _first, _after, rank) => rank;
    case 'percentRank':
      return (_, first) => (size === 1 ? 0 : first / (size - 1));
    case 'cumeDist':
      return (_i, _first, after) => after / size;
    case 'ntile':
      return (i) => tile(i, size, offset as number);
    case 'lag':
    case 'lead':
      return (i) => {
        const n = offsetAt(i);
        if (n === null) return null;
        const lag = fn.kind === 'lag';
        const target =
          index && n !== 0
            ? index.positions[lag ? index.counts[i] - n : index.counts[i + 1] + n - 1]
            : i + (lag ? -n : n);
        if (target >= 0 && target < size) return vector!.get(rows[target]);
        if (!(fn.fallback instanceof Expr)) return fn.fallback;
        missing.push(rows[i]);
        return null;
      };
    case 'nthValue':
    case 'firstValue':
    case 'lastValue':
      return (i, _first, _after, _rank, begin, end) => {
        const n = offsetAt(i);
        if (n === null) return null;
        const last = fn.kind === 'lastValue';
        const target = index
          ? index.positions[last ? index.counts[end] - 1 : index.counts[begin] + n - 1]
          : last
            ? end - 1
            : begin + n - 1;
        return target >= begin && target < end ? vector!.get(rows[target]) : null;
      };
  }
}

function aggregateEvaluator(
  bound: BoundAggregate,
  rows: readonly number[],
  context: ExecutionContext,
): EvaluateRow {
  const { measure } = bound;
  const mergeable = !measure.isDistinct && measure.kind !== 'arrayAgg';
  let tail = new AggregateState(measure);
  let first = 0;
  let split = 0;
  let after = 0;
  let result: unknown;
  const suffixes: AggregateState[] = [];

  return (_i, _first, _after, _rank, begin, end) => {
    if (begin === first && end === after && result !== undefined) return result;
    // The window consists of a suffix of the old block and a growing tail.
    // Once the old block expires, transfer the tail in reverse order. Each
    // row of a mergeable aggregate is read at most twice, at any frame width.
    if (begin > split) {
      suffixes.length = 0;
      if (mergeable) {
        for (let j = after - 1; j >= begin; j--) {
          if ((j & 1023) === 0) context.check();
          const suffix = new AggregateState(measure);
          suffix.add(bound, rows[j]);
          if (suffixes.length) suffix.append(suffixes[suffixes.length - 1]);
          suffixes.push(suffix);
        }
        split = after = Math.max(after, begin);
      } else {
        split = after = begin;
      }
      tail = new AggregateState(measure);
    } else {
      suffixes.length = split - begin;
    }
    first = begin;
    while (after < end) {
      if ((after & 1023) === 0) context.check();
      tail.add(bound, rows[after++]);
    }
    if (suffixes.length === 0) return (result = tail.result());
    const combined = new AggregateState(measure);
    combined.append(suffixes[suffixes.length - 1]);
    combined.append(tail);
    return (result = combined.result());
  };
}

export function windowBatch(
  batch: RowVector,
  spec: WindowSpec,
  measures: Measures,
  context: ExecutionContext,
): RowVector {
  context.reserve(batch.length);
  const frame = spec.frame ?? defaultFrame;
  const { start, end = 0 } = frame;
  const compare = rowComparator(batch, normalizeOrder(spec.orderBy ?? []));
  const functions = Object.values(measures);
  const aggregates = bindAggregates(
    batch,
    functions.filter((fn) => fn instanceof Aggregate),
  );
  const sources = new Set<Expr>();
  for (const fn of functions) {
    if (fn instanceof WindowFunction) {
      if (fn.expr) sources.add(fn.expr);
      if (fn.offset instanceof Expr) sources.add(fn.offset);
    }
  }
  const expressions = [...sources];
  const vectors = evaluateAll(batch, expressions);
  const inputs = new Map(expressions.map((expr, i) => [expr, vectors[i]]));
  const missing = functions.map(() => new Array<number>());
  const output = functions.map(() => new Array<unknown>(batch.length));

  for (const rows of partitions(batch, spec.partitionBy ?? [], context)) {
    context.check();
    const size = rows.length;
    if (spec.orderBy?.length) rows.sort(compare);
    let aggIndex = 0;
    const evaluators = functions.map((fn, i) =>
      fn instanceof Aggregate
        ? aggregateEvaluator(aggregates[aggIndex++], rows, context)
        : windowEvaluator(fn, inputs, rows, missing[i]),
    );

    let dense = 0;
    for (let first = 0, after = 0; first < size; first = after) {
      after = first + 1;
      while (after < size && compare(rows[first], rows[after]) === 0) after++;
      dense++;
      for (let i = first; i < after; i++) {
        if ((i & 1023) === 0) context.check();
        const begin =
          start === 'unbounded' ? 0 : frame.type === 'range' ? first : Math.max(0, Math.min(size, i + start));
        const limit =
          end === 'unbounded'
            ? size
            : frame.type === 'range'
              ? after
              : Math.max(0, Math.min(size, i + end + 1));
        for (let j = 0; j < evaluators.length; j++) {
          output[j][rows[i]] = evaluators[j](i, first, after, dense, begin, limit);
        }
      }
    }
  }
  // A fallback belongs to the requesting row and is needed only when the
  // target lies outside its partition. Null offsets and null values stay null.
  functions.forEach((fn, i) => {
    const indices = missing[i];
    if (!indices.length || !(fn instanceof WindowFunction) || !(fn.fallback instanceof Expr)) return;
    const fallback = fn.fallback.evaluate(batch.take(indices));
    for (let j = 0; j < indices.length; j++) output[i][indices[j]] = fallback.get(j);
  });

  return new RowVector(
    {
      ...batch.columns,
      ...Object.fromEntries(Object.keys(measures).map((name, i) => [name, output[i]])),
    },
    batch.length,
  );
}
