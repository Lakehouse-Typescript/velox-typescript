# Working with vectors

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md)

A `RowVector` holds equal-length columns. Use `column(name).get(i)` for one cell,
`get(i)` for one row, and `toRows()` for a complete batch. Positions start at zero.
`slice(start, end)` uses an exclusive end and shares the underlying columns.

```ts
import {
  ConstantVector, DictionaryVector, FlatVector, LazyVector, RowVector, SelectivityVector,
} from 'velox-typescript';

const cities = new FlatVector(['Lima', 'Oslo']);
const batch = new RowVector({
  city: new DictionaryVector(cities, [1, 0, null, 1]),
  currency: new ConstantVector('EUR', 4),
  amount: new LazyVector(4, () => new Int32Array([18, 12, 7, 30])),
});

const selected = new SelectivityVector(4, false);
selected.setSelected(0, true).setSelected(3, true);
const orders = batch.take(selected);
console.log(orders.column('city').toArray());   // ['Oslo', 'Oslo']
console.log(orders.column('amount').toArray()); // [18, 30]
```

The first read of a visible amount calls the synchronous loader once for the
whole column. The vector caches the result or the load error. The loader can
return an array, typed array or vector with the declared length.

## Selection and decoding

- `take([3, 0, 3, null])` gathers rows in the given order. The final position
  adds a null to every column. A null in the original column also stays null.
- `new RowIndices(sourceLength, indices)` prepares a reusable mapping for
  batches of the same length. Each batch shares the mapping across its columns.
- `new SelectivityVector(length)` starts with every row selected. Pass `false`
  for an empty selection. Iterate over positions with `for ... of` or use
  `countSelected`. Each call to `take` snapshots the selection in ascending order.
- `new DecodedVector(vector)` resolves nested dictionaries and slices to one
  `base`. `index(i)` returns the base position or null for a null mapping.
  `isNullAt(i)` also accounts for nulls stored in the base column.

## Nested values

Array and map columns use **one more offset than rows**. Consecutive offsets
give a range in the child vector. An optional validity flag per row distinguishes
a present, empty collection from a null collection.

```ts
import { ArrayVector, MapVector } from 'velox-typescript';

const tags = new ArrayVector([0, 2, 2, 2], ['red', 'sale'], [1, 1, 0]);
console.log(tags.toArray()); // [['red', 'sale'], [], null]

const prices = new MapVector([0, 2, 3], ['S', 'M', 'S'], [10, 12, null]);
console.log(prices.get(0)?.get('M')); // 12
```

Map keys are unique within each visible row. Arrays and records used as keys
compare by content. Each read returns a fresh array or map.

## Ownership and schemas

Flat vectors copy input slots, retaining typed numeric widths. Nested objects
and byte views stored in slots are shared, so treat them as immutable. Missing
properties and `undefined` become null. `RowVector.fromRows(rows, names)` selects
named columns and preserves a schema for empty input. Column order follows
`Object.keys`, including its ordering of integer-like names.

`RowVector.concat(batches)` combines matching schemas through views of the
input vectors. `new RowVector({}, count)` represents a batch with zero columns
and an explicit row count. Vector lengths range from 0 through 4,294,967,295.
