# Aggregates and windows

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md)

Use `aggregate` for one result per group. Use `window` to keep each input row
and append results for its partition. Both accept column names and expressions.
A callback gives each input column its inferred TypeScript type.

## Grouped totals

```ts
import { agg, fromColumns } from 'velox-typescript';

const sales = fromColumns({
  store: ['Leeds', 'Bath', 'Leeds', 'Leeds'],
  price: [15n, 8n, 20n, 15n],
  paid: [true, true, false, true],
});
const totals = await sales.aggregate(['store'], s => ({
  orders: agg.count(),
  revenue: agg.sum(s.price).filter(s.paid),
  prices: agg.countDistinct(s.price),
})).toRows();
// [{ store: 'Leeds', orders: 3, revenue: 30n, prices: 2 },
//  { store: 'Bath', orders: 1, revenue: 8n, prices: 1 }]
```

Groups appear in the order of their first input row. Null keys form a group
together. Pass `[]` as the keys for a single total, including on empty input.
Counts start at zero. Other measures return null until they receive a value.

| Measure | Result |
| --- | --- |
| `count()`, `count(x)`, `countIf(flag)` | Number of rows, present values, or true flags |
| `sum(x)`, `avg(x)` | Total and mean of present numbers or bigints. A bigint total stays exact. The mean is a number. |
| `min(x)`, `max(x)` | Smallest and largest present values. NaN sorts above infinity. |
| `minBy(x, key)`, `maxBy(x, key)` | Payload at the first minimum or maximum present key, including a null payload |
| `arbitrary(x)` | First present value in input order |
| `boolAnd(x)`, `boolOr(x)` | Whether all or any present flags are true |
| `arrayAgg(x)` | Array in input order, including null entries |
| `variance(x)`, `stddev(x)` | Sample variance and standard deviation for at least two values |
| `variancePop(x)`, `stddevPop(x)` | Population variance and standard deviation |

For finite inputs, totals and sums of squares retain the exact binary values
across batches and window frames. Each statistic rounds once to its result
type. For example, `[1e16, 1e16 + 2]` has population variance `1` in either
order. The population standard deviation of `[1e308, -1e308]` is `1e308`,
even though the corresponding variance rounds to infinity.

`.filter(condition)` evaluates the input expressions only for rows where the
condition is true. `.distinct()` keeps the first occurrence of each argument
tuple. For example, `agg.countDistinct('price')` means
`agg.count('price').distinct()`. Arrays, records and maps compare by content.

## Running totals and ties

```ts
import { agg, fromColumns, win } from 'velox-typescript';

const events = fromColumns({
  account: ['a', 'b', 'a', 'a'],
  day: [2, 1, 1, 2],
  amount: [3, 7, 5, 4],
});
const byDay = { partitionBy: ['account'], orderBy: ['day'] };
const rows = await events
  .window(byDay, c => ({ throughDay: agg.sum(c.amount), rank: win.rank() }))
  .window({ ...byDay, frame: { type: 'rows', start: -1 } }, c => ({
    lastTwo: agg.sum(c.amount),
    previous: win.lag(c.amount),
  }))
  .toRows();
// rows.map(r => r.throughDay) → [12, 7, 5, 12]
// rows.map(r => r.lastTwo)    → [8, 7, 5, 7]
// rows.map(r => r.previous)   → [5, null, null, 3]
```

Window ordering determines positions inside each partition. Ties retain input
order. The output keeps the original row order. Use a final `orderBy` to
arrange the result. Bare names mean ascending order with nulls last. Use
`col('day').desc('first')` for descending order with nulls first.

The default frame starts at the beginning of the partition and includes every
row tied on the current ordering keys. With an empty ordering list the entire
partition is one tie. The following frames use inclusive bounds.

| Frame | Rows included |
| --- | --- |
| `{ type: 'range', start: 0 }` | All peers of the current row |
| `{ type: 'rows', start: -2, end: 1 }` | Two positions before through one position after the current row |
| `{ type: 'rows', start: 'unbounded' }` | Running total through the current position |
| `{ type: 'rows', start: 0, end: 'unbounded' }` | Current position through the end of the partition |

An omitted end means `0`. Frame boundaries stay within the partition.
`range` accepts `0` and `'unbounded'`. All `agg` functions work over a frame.

- `win.rowNumber()` starts at one. `rank()` assigns peers the same position and
  leaves gaps. `denseRank()` counts peer groups consecutively.
- `percentRank()` divides the number of rows before the peer group by the
  partition size minus one. A singleton scores zero. `cumeDist()` gives the
  fraction of rows through the last peer.
- `ntile(n)` splits the partition into up to `n` buckets. Earlier buckets
  receive the extra rows.
- `lag(x, offset, fallback)` and `lead(x, offset, fallback)` look backward or
  forward in the partition. The default offset is one, and zero reads the
  current row. Outside the partition the default fallback is null. A fallback
  expression runs only on rows that need it. Strings here are literal values,
  and `col('backup')` reads the column on the requesting row.
- `firstValue(x)`, `lastValue(x)` and `nthValue(x, n)` read the frame. Positions
  start at one. Append `.ignoreNulls()` to these functions or to `lag` and
  `lead` to count present values.

Offsets and positions accept integral numbers, bigints, or expressions such as
`win.lag(c.amount, c.steps, c.backup)` and `win.nthValue(c.amount, c.position)`.
A null offset or position yields null. For `lag` and `lead` use offsets from
zero, and for `nthValue` use positions from one.

## Memory and work

Grouped aggregation reads one batch at a time. The operator counts each group
and each retained distinct tuple or array item toward `maxBufferedRows`.
A window buffers its input once and shares a stable sort across its measures.
Running totals advance through each partition once. Moving scalar aggregates
reuse partial results as the frame slides. Moving collections and distinct
aggregates scan their frame when its start changes. For large partitions,
choose a bounded frame to keep those scans and output arrays small.
