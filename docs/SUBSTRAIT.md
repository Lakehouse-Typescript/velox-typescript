# Run a Substrait plan in Velox

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md)

[Page through orders in an Arrow table](#page-through-orders-in-an-arrow-table) · [Reconcile two Arrow sources](#reconcile-two-arrow-sources) · [Bind another source](#bind-another-source) · [Send typed results to Arrow](#send-typed-results-to-arrow)

The [Substrait compiler](https://github.com/Lakehouse-Typescript/substrait) accepts a plan or its Protobuf bytes. Pass the result of `compileNamedTableQuery` for one table or `compileRelationalQuery` for a tree of scans, joins, aggregations and selections. `fromSubstrait` turns either form into a reusable [Velox plan](PLANS.md). Your resolver chooses the source for each scan.

## Page through orders in an Arrow table

Install `velox-typescript`, `arrow-typescript` and a build of `substrait` that exports `compileNamedTableQuery`. Save the following as `orders.mjs` and run `node orders.mjs`.

```js
import {
  booleanType, compileNamedTableQuery, encodePlan, fetch, fieldReference, i64Type,
  literalI32, namedStruct, namedTableRead, planFromRoots, projectNamed, sort, sortField,
} from 'substrait';
import { field, schema, tableFromArrays } from 'arrow-typescript';
import { fromArrow } from 'velox-typescript/arrow';
import { fromSubstrait } from 'velox-typescript/substrait';

const read = namedTableRead(['sales', 'orders'], namedStruct([
  { name: 'id', type: i64Type() },
  { name: 'active', type: booleanType('nullable') },
]), { filter: fieldReference(1) });
const ranked = sort(read, [sortField(fieldReference(0), 'descending-null-last')]);
const page = fetch(ranked, { offset: literalI32(1), count: literalI32(1) });
const root = projectNamed(page, [{ name: 'orderId', expression: fieldReference(0) }]);
const bytes = encodePlan(planFromRoots([root]));

const orders = tableFromArrays({
  id: [9007199254740993n, 9007199254740994n, 9007199254740995n],
  active: [true, null, true],
}, schema([field('id', 'int64', false), field('active', 'bool')]));

const plan = fromSubstrait(compileNamedTableQuery(bytes), (path) => {
  if (path.length === 2 && path[0] === 'sales' && path[1] === 'orders') return fromArrow(orders);
  throw new Error('Unknown table ' + path.join('.'));
});

console.log(await plan.toRows()); // [{ orderId: 9007199254740993n }]
```

The read keeps the two active orders. Velox ranks them by ID, skips the first and names the result `orderId`. Use `plan.explain()` to see the native operators or `await plan.analyze()` for row counts and peak buffered rows.

## Reconcile two Arrow sources

Use `compileRelationalQuery` when a plan contains joins or grouped measures. This example accepts a serialized plan with two named tables, `sales` and `credits`. Its result is ready to share with another Arrow reader.

```js
import { compileRelationalQuery } from 'substrait';
import { fromIPC, toIPC } from 'velox-typescript/arrow';
import { fromSubstrait } from 'velox-typescript/substrait';

export async function reconcile(bytes, salesIPC, creditsIPC) {
  const tables = new Map([
    ['sales', fromIPC(salesIPC)],
    ['credits', fromIPC(creditsIPC)],
  ]);
  const query = compileRelationalQuery(bytes);
  const plan = fromSubstrait(query, (path) => {
    const table = path.length === 1 && tables.get(path[0]);
    if (table) return table;
    throw new Error('Unknown table ' + path.join('.'));
  });
  return toIPC(plan, undefined, { format: 'file' });
}
```

An inner or left join matches every pair with equal, non-null keys. Composite keys can combine several columns, such as a city and a trip ID. A left join retains every sale and fills unmatched credit fields with nulls. Repeated source names stay distinct because each reference uses its position within its immediate input.

| Measure | Input | Result |
| --- | --- | --- |
| `count(*)` | All rows | Required `i64` |
| `count(x)` | Rows with a value for `x` | Required `i64` |
| `sum(x)` | Signed integers | Nullable `i64` |
| `min(x)`, `max(x)` | Signed integers | Nullable, same width as `x` |

With an empty input, a global aggregate returns one row with zero counts and null sums and extrema. A grouped aggregate returns zero rows with the declared Arrow schema. Counts and sums use `bigint` in JavaScript. Integer sums accumulate exactly and a final value beyond the signed 64-bit range raises a `TYPE` error.

## Bind another source

The synchronous resolver receives `(path, fields)` once per distinct scan node at planning time. Return any `PlanBuilder`, including `fromColumns`, `fromIPC`, or `scan` with an asynchronous batch factory. Each field index refers to the corresponding entry in `fields`. Velox matches source columns by exact name, so their physical order can vary.

| Substrait | JavaScript values | Arrow storage |
| --- | --- | --- |
| `bool` | `boolean` | `bool` |
| `i8`, `i16`, `i32` | Signed integers in range, as `number` | `int8`, `int16`, `int32` respectively |
| `i64` | Signed 64-bit `bigint` | `int64` |
| `string` | `string` | `utf8`, `largeUtf8`, `utf8View` |

A nullable field also accepts `null`. Direct Arrow scans check their schema at planning time. For dynamically typed sources, Velox checks values as expressions read them. Comparisons, null checks and boolean calls use SQL three-valued logic. A filter keeps rows that evaluate to true.

Ordering supports both directions, explicit null placement and stable ties. With a bounded fetch, Velox uses TopN for the first `offset + count` rows when the sum is a safe integer. Projection runs last, so filter and ordering columns can stay private to the query.

## Send typed results to Arrow

Pass the returned plan directly to `toArrow(plan)` or `toIPC(plan)` from `velox-typescript/arrow`. Aliases, signed integer widths and nullability carry through even when every value is null or the result has zero rows. A direct field projection also retains Arrow field metadata. For later transformations that change the result type, pass an explicit output schema as shown in the [Arrow guide](ARROW.md).
