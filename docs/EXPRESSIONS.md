# Expressions

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md)

[Nulls and selection](#nulls-and-selection) · [Numbers and casts](#numbers-and-casts) · [Functions](#functions) · [Custom scalar functions](#custom-scalar-functions)

Build expressions with `col(name)`, `lit(value)`, and `call(name, ...args)`. Call arguments, comparison operands, and branches accept expressions or literal values. A string such as `'city'` means the text itself. Use `col('city')` to read the column.

```ts
import { RowVector, call, coalesce, col, evaluateAll, ifElse } from 'velox-typescript';

const batch = new RowVector({
  city: ['Oslo', null, '東京'],
  sales: [12, 8, 0],
  units: [3, 0, 2],
});

const city = coalesce(col<string>('city'), 'Unknown');
const units = col<number>('units');
const price = ifElse(units.gt(0), col<number>('sales').div(units), null);
const [label, amount] = evaluateAll(batch, [call('substr', city, 1, 3), price]);
console.log(label.toArray());  // ['Osl', 'Unk', '東京']
console.log(amount.toArray()); // [4, null, 0]
```

`expr.evaluate(batch)` returns one vector. `evaluateAll(batch, expressions)` and plan projections reuse shared expression objects within each row. Bind an expression once and pass it to several calculations to share its result. Column references retain their input vectors. Built-ins can produce a constant vector for constant inputs and reuse an index mapping shared by dictionary inputs. This keeps work proportional to the number of referenced entries for repeated values.

## Nulls and selection

Comparisons with null produce null. `isNull()`, `isNotNull()`, and `distinctFrom(other)` always return booleans. Use `x.isIn([1, 2, null])` for a membership test. A match returns true. A missing match with a null candidate returns null.

- `x.and(y)` returns false when either side is false. `x.or(y)` returns true when either side is true. A decisive value also masks an error in the other operand for that row. In the remaining cases, a null operand yields null.
- `ifElse(condition, yes, no)` evaluates the selected branch. A true condition selects `yes`. False and null select `no`.
- `coalesce(...args)` stops at the first non-null value. `call('nullif', a, b)` returns null when the values compare equal and returns `a` otherwise.
- `tryExpr(expr)` converts arithmetic, type, and scalar evaluation errors to null on the affected rows. Schema checks happen before evaluation, and execution failures such as cancellation propagate to the caller.
- `expr.tryCast(type)` converts a failed conversion to null. Errors while evaluating the input expression still propagate. For example, `tryExpr(lit(1n).div(0n).cast('double'))` produces null, while `lit(1n).div(0n).tryCast('double')` reports division by zero.

## Numbers and casts

Use JavaScript `number` for double precision and `bigint` for exact integers. Both operands in an arithmetic operation use the same representation. Number division follows IEEE 754, including infinity and NaN. Bigint arithmetic supports arbitrary precision, division truncates toward zero, and a zero divisor raises an arithmetic error. Equality distinguishes numbers from bigints. NaN compares equal to NaN and sorts after other numbers in ascending order.

| Cast target | Result |
| --- | --- |
| `'integer'` | A number in the signed 32-bit range |
| `'bigint'` | A bigint in the signed 64-bit range |
| `'double'` | A number, with JavaScript floating-point precision |
| `'boolean'` | A boolean from a number, bigint, boolean, or the text true, false, t, f, 1, 0 |
| `'varchar'` | A string from a scalar, or an ISO timestamp from a Date |

Numeric casts to integer types round halves away from zero and map NaN to zero. Integer text accepts a sign and decimal digits. Use `col('amount').cast('double').cast('bigint')` to parse and round decimal text.

## Functions

Function names in `call()` are case-insensitive. Most scalar functions return null when any argument is null. The conditional and null-handling functions above select inputs individually.

| Group | Function names accepted by `call` |
| --- | --- |
| Arithmetic | `plus`, `minus`, `multiply`, `divide`, `mod`, `abs`, `negate`, `sqrt`, `floor`, `ceil`, `round` |
| Comparison | `eq`, `neq`, `lt`, `lte`, `gt`, `gte`, `between`, `greatest`, `least`, `in`, `distinct_from` |
| Logic and selection | `and`, `or`, `not`, `if`, `coalesce`, `nullif`, `try`, `is_null`, `is_not_null` |
| Strings | `lower`, `upper`, `length`, `trim`, `concat`, `starts_with`, `ends_with`, `substr`, `replace`, `split` |
| Arrays and maps | `element_at`, `cardinality`, `contains` |

Fluent arithmetic uses `add`, `sub`, `mul`, `div`, `mod`, `abs`, and `negate`. Use `expr.asc()` and `expr.desc('first')` for ordering. Both directions place nulls last by default.

String positions count Unicode code points. `substr(text, start, length?)` and array `element_at(array, index)` count from 1 or backward from −1. Position zero gives an empty substring and raises an error for arrays. Map lookup uses structural equality and returns null for a missing key. `length` counts bytes for a Uint8Array.

## Custom scalar functions

`scalar(name, fn, options?)` creates a local expression builder. Callbacks run synchronously and receive the values for one row. Null inputs propagate by default. Use `nullHandling: 'call'` to pass nulls to the callback. Set `deterministic: true` for pure functions that always give the same result for the same inputs. This enables constant folding and dictionary reuse.

```ts
import { RowVector, col, scalar } from 'velox-typescript';

const cents = scalar('cents', (price: number) => Math.round(price * 100), {
  deterministic: true,
});
const prices = new RowVector({ price: [2.5, null, 4.75] });
console.log(cents(col('price')).evaluate(prices).toArray()); // [250, null, 475]
```

The upstream Velox documentation describes [expression trees](https://facebookincubator.github.io/velox/velox-in-10-min.html), [numeric operations](https://facebookincubator.github.io/velox/functions/presto/math.html), and [cast semantics](https://facebookincubator.github.io/velox/functions/presto/conversion.html).
