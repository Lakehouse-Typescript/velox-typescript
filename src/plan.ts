import { Aggregate, aggregateBatches, validateAggregates } from './aggregate.js';
import { VeloxError } from './errors.js';
import {
  execute,
  explain,
  fields,
  gather,
  node,
  requireFields,
  requireSchema,
  type ExecutionContext,
  type ExecutionOptions,
  type OperatorStats,
  type PlanNode,
} from './execution.js';
import { col, evaluateAll, Expr } from './expression.js';
import { joinNode, type JoinKeys, type JoinOptions } from './join.js';
import {
  distinctNode,
  limitNode,
  setNode,
  sortNode,
  unnestNode,
  type OrderBy,
  type UnnestOptions,
} from './operators.js';
import { RowVector, Vector, type Row, type VectorInput } from './vector.js';
import { validateWindow, windowBatch, type WindowFunction, type WindowSpec } from './window.js';

type Keys<R> = Extract<keyof R, string>;
export type Columns<R> = { readonly [K in Keys<R>]-?: Expr<NonNullable<R[K]>> };
type Build<R, T> = T | ((columns: Columns<R>) => T);
// A field omitted from every object cannot be discovered at runtime.
// Preserve optional keys, and normalize explicit undefined cells to null.
type Normalized<R> = { [K in keyof R]: undefined extends R[K] ? Exclude<R[K], undefined> | null : R[K] };
type FromColumns<C> = {
  [K in keyof C]: C[K] extends Vector<infer V>
    ? V | null
    : C[K] extends ArrayLike<infer V>
      ? V extends undefined
        ? null
        : V
      : never;
};
type Unnested<R, K extends keyof R, A extends string, O> = Omit<R, K> &
  Record<A, NonNullable<R[K]> extends readonly (infer E)[] ? Exclude<E, undefined> | null : unknown> &
  (O extends { ordinality: infer N extends string } ? Record<N, number | null> : {});
type Projection = Readonly<Record<string, Expr>>;
type Projected<P> = { [K in keyof P]: P[K] extends Expr<infer V> ? V | null : never };
type Measures = Readonly<Record<string, Aggregate>>;
type Windows = Readonly<Record<string, WindowFunction | Aggregate>>;
type Results<M> = {
  [K in keyof M]: M[K] extends Aggregate<infer V> ? V : M[K] extends WindowFunction<infer V> ? V : never;
};
type Nullable<R> = { [K in keyof R]: R[K] | null };
type RightNames<L, R, O> = {
  [
    K in Keys<R> as O extends { rightPrefix: infer P extends string }
      ? `${P}${K}`
      : K extends keyof L
        ? `right.${K}`
        : K
  ]: R[K];
};
type JoinResult<L, R, O, T> = T extends 'semi' | 'anti'
  ? L
  : (T extends 'right' | 'full' ? Nullable<L> : L) &
      (T extends 'left' | 'full' ? Nullable<RightNames<L, R, O>> : RightNames<L, R, O>);
type Joined<L, R, O extends JoinOptions> = O extends unknown
  ? JoinResult<L, R, O, 'type' extends keyof O ? O['type'] : 'inner'>
  : never;

export type BatchSource = (context: ExecutionContext) => AsyncIterable<RowVector> | Iterable<RowVector>;
export interface Analysis<R> {
  readonly rows: R[];
  readonly stats: readonly OperatorStats[];
  readonly plan: string;
}

function build<R, T>(names: readonly string[], spec: Build<R, T>): T {
  if (typeof spec !== 'function') return spec;
  const columns = Object.fromEntries(names.map((name) => [name, col(name)])) as Columns<R>;
  return (spec as (columns: Columns<R>) => T)(columns);
}

function checkExpression(expr: Expr, names: readonly string[]): void {
  if (!(expr instanceof Expr)) throw new VeloxError('INVALID_ARGUMENT', 'Expected an expression');
  expr.validate(names);
}

/** A reusable plan. Every operator returns a new builder and each execution has independent state. */
export class PlanBuilder<R extends object = Row> {
  readonly #root: PlanNode;

  private constructor(root: PlanNode) {
    this.#root = root;
  }

  get names(): readonly string[] {
    return this.#root.names;
  }

  static fromRows<R extends object>(rows: readonly R[]): PlanBuilder<Normalized<R>>;
  static fromRows(rows: readonly object[], names: readonly string[]): PlanBuilder;
  static fromRows(rows: readonly object[], names?: readonly string[]): PlanBuilder {
    return PlanBuilder.values(RowVector.fromRows(rows as Row[], names));
  }

  static fromColumns<C extends Readonly<Record<string, VectorInput>>>(
    columns: C,
  ): PlanBuilder<FromColumns<C>> {
    return PlanBuilder.values(new RowVector(columns)) as PlanBuilder<FromColumns<C>>;
  }

  static values(...batches: readonly RowVector[]): PlanBuilder {
    const names = batches[0]?.names ?? [];
    for (const batch of batches) requireSchema(names, batch.names);
    const rows = batches.reduce((sum, batch) => sum + batch.length, 0);
    return new PlanBuilder(
      node('Values', rows + ' rows', names, [], async function* () {
        yield* batches;
      }),
    );
  }

  /** A factory is invoked once for each execution, on first demand. */
  static scan<R extends object = Row>(
    names: readonly string[],
    source: BatchSource,
    label = 'source',
  ): PlanBuilder<R> {
    return new PlanBuilder(
      node('TableScan', label, names, [], async function* (_, ctx) {
        yield* source(ctx);
      }),
    );
  }

  filter(predicate: Build<R, Expr>): PlanBuilder<R> {
    const expr = build(this.names, predicate);
    checkExpression(expr, this.names);
    return new PlanBuilder(
      node('Filter', String(expr), this.names, [this.#root], async function* ([input]) {
        for await (const batch of input) {
          const mask = expr.evaluate(batch);
          const indices: number[] = [];
          for (let i = 0; i < batch.length; i++) {
            const value = mask.get(i);
            if (value === true) indices.push(i);
            else if (value !== false && value !== null)
              throw new VeloxError('TYPE', 'Filter must evaluate to a boolean');
          }
          if (indices.length) yield indices.length === batch.length ? batch : batch.take(indices);
        }
      }),
    );
  }

  project<P extends Projection>(projection: Build<R, P>): PlanBuilder<Projected<P>> {
    const expressions = build(this.names, projection);
    const names = Object.keys(expressions);
    const values = Object.values(expressions);
    for (const expr of values) checkExpression(expr, this.names);
    const detail = names.map((name, i) => name + ' = ' + values[i]).join(', ');
    return new PlanBuilder(
      node('Project', detail, names, [this.#root], async function* ([input]) {
        for await (const batch of input) {
          const columns = evaluateAll(batch, values);
          yield new RowVector(Object.fromEntries(names.map((name, i) => [name, columns[i]])), batch.length);
        }
      }),
    );
  }

  select<K extends Keys<R>>(...names: K[]): PlanBuilder<Pick<R, K>> {
    fields(names);
    return this.project(Object.fromEntries(names.map((name) => [name, col(name)]))) as PlanBuilder<
      Pick<R, K>
    >;
  }

  limit(count: number, offset = 0): PlanBuilder<R> {
    return new PlanBuilder(limitNode(this.#root, count, offset));
  }

  orderBy(by: Build<R, OrderBy<Keys<R>>>): PlanBuilder<R> {
    return new PlanBuilder(sortNode(this.#root, build(this.names, by)));
  }

  topN(count: number, by: Build<R, OrderBy<Keys<R>>>): PlanBuilder<R> {
    return new PlanBuilder(sortNode(this.#root, build(this.names, by), count));
  }

  distinct(keys: readonly Keys<R>[] = this.names as readonly Keys<R>[]): PlanBuilder<R> {
    return new PlanBuilder(distinctNode(this.#root, keys));
  }

  unionAll(other: PlanBuilder<R>): PlanBuilder<R> {
    return new PlanBuilder(setNode(this.#root, other.#root, 'UnionAll', true));
  }
  union(other: PlanBuilder<R>): PlanBuilder<R> {
    return this.unionAll(other).distinct();
  }
  intersect(other: PlanBuilder<R>, all = false): PlanBuilder<R> {
    return new PlanBuilder(setNode(this.#root, other.#root, 'Intersect', all));
  }
  except(other: PlanBuilder<R>, all = false): PlanBuilder<R> {
    return new PlanBuilder(setNode(this.#root, other.#root, 'Except', all));
  }

  hashJoin<S extends object, const O extends JoinOptions = {}>(
    right: PlanBuilder<S>,
    keys: JoinKeys<Keys<R>, Keys<S>>,
    options?: O,
  ): PlanBuilder<Joined<R, S, O>> {
    return new PlanBuilder(joinNode(this.#root, right.#root, keys, options ?? {}));
  }

  crossJoin<S extends object>(right: PlanBuilder<S>): PlanBuilder<Joined<R, S, {}>> {
    return new PlanBuilder(joinNode(this.#root, right.#root, [], {}, true));
  }

  unnest<K extends Keys<R>, A extends string = K, const O extends UnnestOptions = {}>(
    name: K,
    as?: A,
    options?: O,
  ): PlanBuilder<Unnested<R, K, A, O>> {
    return new PlanBuilder(unnestNode(this.#root, name, as ?? name, options ?? {}));
  }

  aggregate<K extends Keys<R>, M extends Measures>(
    keys: readonly K[],
    measures: Build<R, M>,
  ): PlanBuilder<Pick<R, K> & Results<M>> {
    const groupBy = fields(keys);
    requireFields(this.names, groupBy);
    const specs = { ...build(this.names, measures) };
    validateAggregates(this.names, specs);
    const detail =
      'by [' +
      groupBy.join(', ') +
      '] ' +
      Object.entries(specs)
        .map(
          ([name, m]) =>
            name +
            ' = ' +
            m.kind +
            '(' +
            (m.isDistinct ? 'distinct ' : '') +
            m.args.join(', ') +
            ')' +
            (m.predicate ? ' filter ' + m.predicate : ''),
        )
        .join(', ');
    return new PlanBuilder(
      node('Aggregation', detail, [...groupBy, ...Object.keys(specs)], [this.#root], ([input], ctx) =>
        aggregateBatches(input, groupBy, specs, ctx),
      ),
    );
  }

  window<M extends Windows>(spec: WindowSpec, measures: Build<R, M>): PlanBuilder<R & Results<M>> {
    const snapshot: WindowSpec = {
      ...spec,
      partitionBy: spec.partitionBy && [...spec.partitionBy],
      orderBy: spec.orderBy?.map((key) => (typeof key === 'string' ? key : { ...key })),
      frame: spec.frame && { ...spec.frame },
    };
    const specs = { ...build(this.names, measures) };
    validateWindow(this.names, snapshot, specs);
    const names = this.names;
    return new PlanBuilder(
      node(
        'Window',
        Object.keys(specs).join(', '),
        [...names, ...Object.keys(specs)],
        [this.#root],
        async function* ([input], ctx) {
          const batch = await gather(input, names, ctx);
          if (batch.length) yield windowBatch(batch, snapshot, specs, ctx);
        },
      ),
    );
  }

  explain(): string {
    return explain(this.#root);
  }

  batches(options: ExecutionOptions = {}): AsyncIterable<RowVector> {
    return execute(this.#root, options);
  }

  async *rows(options: ExecutionOptions = {}): AsyncIterableIterator<R> {
    const { signal } = options;
    for await (const batch of this.batches(options)) {
      for (let i = 0; i < batch.length; i++) {
        if (signal?.aborted) throw new VeloxError('CANCELLED', 'Query cancelled', signal.reason);
        yield batch.get(i) as R;
      }
    }
  }

  async execute(options: ExecutionOptions = {}): Promise<RowVector> {
    const batches: RowVector[] = [];
    for await (const batch of this.batches(options)) batches.push(batch);
    return batches.length ? RowVector.concat(batches) : RowVector.fromRows([], this.names);
  }

  async toRows(options: ExecutionOptions = {}): Promise<R[]> {
    const rows: R[] = [];
    for await (const batch of this.batches(options)) for (const row of batch) rows.push(row as R);
    return rows;
  }

  async analyze(options: ExecutionOptions = {}): Promise<Analysis<R>> {
    const stats: OperatorStats[] = [];
    const rows: R[] = [];
    for await (const batch of execute(this.#root, options, stats))
      for (const row of batch) rows.push(row as R);
    return { rows, stats, plan: this.explain() };
  }
}

export const { fromRows, fromColumns, values, scan } = PlanBuilder;
