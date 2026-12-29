# Run a Substrait plan in Velox

[`compileNamedTableQuery`](https://github.com/Lakehouse-Typescript/substrait) binds a Substrait plan or Protobuf bytes to one named table. Pass its result to `fromSubstrait` to get a reusable [Velox plan](PLANS.md). The bridge uses the compiled query directly. Your resolver chooses the local data source.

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

## Bind another source

The synchronous resolver receives `(path, fields)` once at planning time. Return any `PlanBuilder`, including `fromColumns`, `fromIPC`, or `scan` with an asynchronous batch factory. Each field index refers to the corresponding entry in `fields`. Velox matches source columns by exact name, so their physical order can vary.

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
