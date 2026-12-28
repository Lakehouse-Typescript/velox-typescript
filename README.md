# Velox TypeScript — Vectorized query execution for Node.js

Run [Velox-style queries](https://facebookincubator.github.io/velox/velox-in-10-min.html) over columnar data in TypeScript. Filter, join and aggregate batches in one Node.js process with in-memory operator state. The core runs entirely on the Node.js standard library.

Node.js 22.18+ · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/velox-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Install the development dependencies and build the package from this checkout.

```sh
npm ci
npm run build
```

Save the following as `sales.mjs` in the project directory and run `node sales.mjs`. The query sums sales by region and sorts the results by name.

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

```text
[ { region: 'east', sales: 20 }, { region: 'west', sales: 9 } ]
```

## Inspect the query

Use `totals.explain()` to inspect the plan before execution. Run `await totals.analyze()` to collect rows and operator statistics together. For batch processing, iterate over `totals.batches()` with `for await`.

Explore the [plan builder](docs/PLANS.md), [vector encodings](docs/VECTORS.md), [expressions](docs/EXPRESSIONS.md), and [aggregates and windows](docs/ANALYTICS.md).

## Work with data

Run `node examples/orders.ts` for a typed join and ranked sales report or `node examples/stream.ts` to limit a generated stream. Try `node examples/files.ts` for a Parquet-to-Arrow conversion.

For [Arrow IPC](docs/ARROW.md) and [Parquet](docs/PARQUET.md), install the matching optional peer, `arrow-typescript` or `parquet-typescript`.

## Development

Run `npm test` for the local suite. The [development guide](docs/DEVELOPMENT.md) covers packaging, reference checks with SQLite and [PyVelox](https://facebookincubator.github.io/velox/bindings/python/README_generated_pyvelox.html), and local installation.
