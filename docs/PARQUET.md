# Apache Parquet

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md)

The optional `velox-typescript/parquet` entry point uses `parquet-typescript` for metadata, projected reads and streaming writes. Install it alongside the core package.

```sh
npm install 'parquet-typescript@>=0.6.0'
```

## Filter before projecting

This example writes a file in memory. The scan filters on `paid` and returns only `id`. Bigints retain the full precision of the Parquet long type.

```ts
import { fromRows } from 'velox-typescript';
import { fromParquet, toParquet } from 'velox-typescript/parquet';

const orders = fromRows([
  { id: 9007199254740993n, paid: true },
  { id: 42n, paid: false },
]);

const bytes = await toParquet(orders, [
  { name: 'id', type: 'long', required: true },
  { name: 'paid', type: 'boolean' },
], { compression: 'snappy' });

const paid = await fromParquet(bytes, {
  columns: ['id'],
  filter: { column: 'paid', op: 'eq', value: true },
});
console.log(await paid.toRows()); // [{ id: 9007199254740993n }]
```

## Inputs and output

- Projected Parquet batches feed Velox vectors directly. The execution batch size sets the maximum rows per batch, and each batch owns its column data.
- `await fromParquet(source, options?)` accepts a local path, file URL, `Uint8Array`, `ArrayBuffer` or range source. A range source exposes `size` and either `readRange(offset, length, signal?)` or asynchronous `read(offset, length, signal?)`. Return exactly the requested bytes.
- Pass an OpenDAL snapshot directly with `await fromParquet(op.openSnapshot(receipt), { columns: ['id'], limit: 10 })`. Keep the snapshot stable and the operator open while executing the plan. The caller owns the range source.
- Explicit `columns` allow planning before the first read. Inferred names come from the file footer. Each execution opens a fresh scan. An early limit closes the file as soon as downstream has enough rows.
- The reader accepts `columns`, `filter`, `limit`, `signal`, `readLimits` and `rowGroupConcurrency`. Set the filter here to use row-group and page statistics. A subsequent plan filter runs over the resulting batches. With a Parquet reader that supports `exactRanges`, set it to `true` to skip gaps between selected columns.
- `parquetChunks(plan, schema, options?)` yields a stream of encoded byte chunks. Pass that iterable to a writable stream using Node's `pipeline`. `toParquet` collects the chunks into one byte array.
- Use the plan's output field names and order in the write schema. Writer options include the execution options, compression, page sizes and column encodings. The query batch size sets the writer's batch size.

The [files example](../examples/files.ts) turns Parquet input into an Arrow IPC stream.
