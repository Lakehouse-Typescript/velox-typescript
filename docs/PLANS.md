# Building and running plans

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md)

[Inputs](#inputs) · [Join orders to a lookup](#join-orders-to-a-lookup) · [Transform and combine](#transform-and-combine) · [Streaming and diagnostics](#streaming-and-diagnostics)

Each method returns a new plan. Reuse an input to build multiple reports or execute a plan concurrently with different batch sizes. Callbacks receive expressions keyed by the input column names. They run once while building the plan.

## Inputs

| Input | Use |
| --- | --- |
| `fromRows(rows, names?)` | Read object fields. Supply names to project columns or give empty input a schema. |
| `fromColumns({name: values})` | Start with arrays, typed arrays or vectors of equal length. |
| `values(...batches)` | Start with one or more `RowVector` batches sharing a schema. |
| `scan(names, factory, label?)` | Open a fresh sync or async iterable of batches on demand. |

The same constructors are available on `PlanBuilder`. In-memory inputs snapshot the top-level values. Treat nested objects and buffers as immutable while a plan uses them. Missing fields and `undefined` become null. Column names are case sensitive and follow JavaScript object key order, including the ordering of integer-like names. Schemas check column names and order. Values keep their JavaScript types.

## Join orders to a lookup

```ts
import { agg, col, fromRows } from 'velox-typescript';

const orders = fromRows([
  { customer: 1, amount: 14 },
  { customer: 1, amount: 8 },
  { customer: 2, amount: 16 },
  { customer: 3, amount: 7 },
]);
const customers = fromRows([
  { id: 1, city: 'Paris' },
  { id: 2, city: 'Oslo' },
]);

const report = orders
  .hashJoin(customers, { customer: 'id' }, { type: 'left' })
  .aggregate(['city'], c => ({ sales: agg.sum(c.amount) }))
  .topN(2, [col('sales').desc(), 'city']);

console.log(await report.toRows());
// [{ city: 'Paris', sales: 22 }, { city: 'Oslo', sales: 16 }]
```

A hash join builds an index over the right input and streams the left input through it. Use `['id', 'region']` for keys sharing names or `{ customer: 'id' }` to pair a left field with a right field. Each matching pair yields a row. A left or right join includes unmatched rows from that side, with nulls on the other side. A full join includes both sets of unmatched rows.

- The default is `inner`. The other types are `left`, `right`, `full`, `semi` and `anti`. Use `crossJoin(other)` for all pairs.
- A duplicate right column `id` becomes `right.id`. Use `rightPrefix: 'store_'` to prefix every right field. Choose a prefix that keeps all output names unique.
- `filter: col('amount').gt(col('threshold'))` adds a join condition. Only true counts as a match. Use the combined column names in this expression.
- A semi join emits each left row with a match once. An anti join emits each left row with zero matches. Both retain the original left fields.
- Ordinary joins skip null keys. Set `nullsEqual: true` for null-safe key comparison. Use `{ type: 'anti', nullAware: true }` for a single-key SQL `NOT IN` condition. An empty build accepts every probe row. A null build key produces an empty result. With a nonempty, null-free build, null probe keys yield unknown and the filter skips them.

## Transform and combine

| Operator | Behavior |
| --- | --- |
| `filter(predicate)` | Keep rows where the expression yields true. |
| `project({alias: expression})` | Calculate named columns together. Shared expressions reuse values. |
| `select('id', 'city')` | Pass through a subset of columns. `select()` keeps the row count. |
| `unnest('items', 'item', { ordinality: 'pos', outer: true })` | Replace an array with one row per element. Positions start at one. Outer mode keeps empty and null arrays with null fields. |
| `orderBy(['city', col('revenue').desc()])` | Stable ordering. Defaults to ascending with nulls last. Both directions support `'first'` and `'last'`. |
| `topN(10, col('revenue').desc())` | Keep the best ten candidates in a heap and sort them in output order. |
| `limit(10, 20)` | Skip twenty rows and return up to ten. Close the input once the limit is met. |
| `distinct(keys?)` | Keep the first occurrence of each key tuple, using all fields by default. |
| `unionAll(other)`, `union(other)` | Concatenate matching schemas, preserving all rows or retaining distinct rows. |
| `intersect(other, all?)`, `except(other, all?)` | Return distinct common or left-only rows. Pass true to account for repeated occurrences. |

Grouping, set operations and joins compare tuples structurally. Key types matter, so `1`, `1n` and `'1'` form different groups. Nulls form one group. NaNs are equal, and both signs of zero share a key. Rows and maps compare by their entries. Arrays compare by position. Use explicit casts to align input types. Ordering works with matching numbers, bigints, booleans, strings, dates, bytes and lexicographic arrays.

## Streaming and diagnostics

```ts
import { RowVector, scan } from 'velox-typescript';

const source = scan<{ id: number }>(['id'], async function* ({ check }) {
  for (let i = 0; i < 3; i++) {
    check();
    yield new RowVector({ id: [2 * i, 2 * i + 1] });
  }
}, 'events');

const query = source.filter(c => c.id.gt(1)).limit(2);
for await (const batch of query.batches({ batchSize: 2 })) {
  console.log(batch.column('id').toArray()); // [2, 3]
}
```

Use `batches()` for vectors or `rows()` for async row iteration. The caller controls the pace. Put resource cleanup in the factory's `finally` block. Pass its `signal` to any pending I/O. A factory can use `batchSize` to size each read. Execution splits larger batches and skips empty ones.

`execute()` collects a single `RowVector`. `toRows()` collects plain objects. `explain()` shows the plan before it runs. `analyze()` runs once and returns `{ rows, plan, stats }`. Stats use plan IDs, count both inputs of a join, and report rows, output batches and the peak logical buffer size. Elapsed time includes upstream work while pulling each batch, so a parent and child can measure the same work.

Every execution accepts these options.

- `batchSize` defaults to 1,024 rows.
- `signal` enables cooperative cancellation at batch boundaries, inside long loops and between streamed rows. Pass the same signal to asynchronous data sources.
- `maxBufferedRows` applies separately to each buffering operator. It accounts for build rows in hash joins, retained candidates in TopN, keys in set operations, aggregate groups and retained aggregate items, and complete input rows in sorting and windows. Vector views can share larger backing buffers. The limit measures logical entries. Allow room separately for source storage, vector payloads and collected output.

Catch `VeloxError` and inspect `code` for `SCHEMA`, `TYPE`, `BOUNDS`, `INVALID_ARGUMENT`, `EXPRESSION`, `ARITHMETIC`, `IO`, `CANCELLED`, `RESOURCE_LIMIT` or `EXECUTION`. The `cause` property retains underlying errors where available.
