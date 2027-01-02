# Velox TypeScript - Run vectorized queries on columnar data in Node.js

Build [Velox-style queries](https://facebookincubator.github.io/velox/velox-in-10-min.html) over columns of data in TypeScript. Filter, join or aggregate a batch, then inspect how many rows each step processed. The core runs in one Node.js process, keeps operator state in memory and uses the Node.js standard library.

Node.js 22.18+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [Compare results across engines](#compare-results-across-engines) · [Features](https://github.com/Lakehouse-Typescript/velox-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Build the package from the repository root.

```sh
npm ci
npm run build
```

Save this as `sales.mjs` and run `node sales.mjs` from the same directory. Each position in the two arrays represents one sale. The query sums the amounts by region.

```js
import { agg, fromColumns } from 'velox-typescript';

const totals = fromColumns({
  region: ['east', 'west', 'east'],
  amount: [12, 9, 8],
})
  .aggregate(['region'], ({ amount }) => ({ sales: agg.sum(amount) }))
  .orderBy(['region']);

console.log(await totals.toRows());
```

The result is sorted by region. The two east rows contribute 12 and 8 to the same total.

```text
[ { region: 'east', sales: 20 }, { region: 'west', sales: 9 } ]
```

## Inspect the query

- Call `totals.explain()` to see the plan before it runs.
- Use `await totals.analyze()` to get the result rows and statistics for each operation.
- Iterate over `totals.batches()` with `for await` to process one batch at a time.

Explore the [plan builder](docs/PLANS.md), [vector encodings](docs/VECTORS.md), [expressions](docs/EXPRESSIONS.md), and [aggregates and windows](docs/ANALYTICS.md).

## Work with data

| Run from the checkout | What to look for |
| --- | --- |
| `node examples/orders.ts` | A join and a ranked sales report, with Oslo first at 44. |
| `node examples/stream.ts` | A stream filtered to the first four matches, IDs 5, 12, 19 and 26. |
| `node examples/files.ts` | A Parquet scan converted to Arrow, with totals of 9 apples and 8 pears. |

In your own application, install `arrow-typescript` for [Arrow IPC](docs/ARROW.md) and `parquet-typescript` for [Parquet](docs/PARQUET.md).

To run a [Substrait query](docs/SUBSTRAIT.md), pass a compiled query and a table resolver to `fromSubstrait` from `velox-typescript/substrait`. The resolver can supply an Arrow table or a streaming scan.

## Compare results across engines

The [portable orders example](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/portable-orders.md) executes a shared Substrait plan in Velox and DataFusion. Compare the two tied scores. Both engines return Bonn before Oslo because the order ID breaks the tie.

## Run the example locally

From the repository root, run `npm run demo` after installing dependencies to try the [local example](examples/orders.ts). Oslo ranks first with 44 in revenue, followed by Lima with 30.

## Install from source

From the repository root, install this checkout in a temporary project. The last command loads a two-row batch and prints `2`.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
(cd "$app" && node --input-type=module -e "import { fromColumns } from 'velox-typescript'; console.log((await fromColumns({ id: [1, 2] }).toRows()).length)")
```

## Development

Run `npm test` for the local suite. The [development guide](docs/DEVELOPMENT.md) covers packaging, reference checks with SQLite and [PyVelox](https://facebookincubator.github.io/velox/bindings/python/README_generated_pyvelox.html), and local installation.
