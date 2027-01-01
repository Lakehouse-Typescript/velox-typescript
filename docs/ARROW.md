# Apache Arrow and IPC

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md)

The optional `velox-typescript/arrow` entry point connects query plans to
[Arrow TypeScript](https://github.com/Lakehouse-Typescript/arrow-typescript).
Install both packages to exchange tables, record batches and IPC bytes.

```sh
npm install velox-typescript arrow-typescript
```

## Query a table and write a file

```ts
import { field, schema, tableFromArrays } from 'arrow-typescript';
import { col } from 'velox-typescript';
import { fromArrow, fromIPC, toIPC } from 'velox-typescript/arrow';

const input = tableFromArrays({
  city: ['Oslo', 'Lima', 'Oslo'],
  amount: Int32Array.of(9, 20, 15),
});
const orders = fromArrow(input)
  .filter(col('amount').gte(10))
  .orderBy(col('amount').desc());

const output = schema([field('city', 'utf8'), field('amount', 'int32')]);
const bytes = await toIPC(orders, output, { format: 'file', compression: 'lz4' });
const cities = await fromIPC(bytes, { columns: ['city'] }).toRows();
console.log(cities); // [{ city: 'Lima' }, { city: 'Oslo' }]
```

`fromArrow(tableOrBatch)` reads cells directly from Arrow vectors. A projected
column can keep its original Arrow buffers through export. Keep the source
buffers immutable for the lifetime of the plan and its output views.

`fromIPC(bytes, options?)` accepts a `Uint8Array` or `ArrayBuffer`. Files use
the footer to fetch batches on demand. Complete IPC streams decode into an
in-memory table. Use `columns` to select top-level fields in the desired order,
or `columns: []` to keep just the row count. The reader accepts
`maxMetadataBytes`, `maxBodyBytes` and `maxDecodedBytes` from Arrow TypeScript.

## Stream results

Give the writer a schema so it can emit a header before the first row. The
reader takes a factory, opening a fresh source for each execution. Its schema
describes each decoded batch, including any column selection and metadata.

```ts
import { field, schema } from 'arrow-typescript';
import { fromColumns } from 'velox-typescript';
import { fromIPCStream, ipcChunks } from 'velox-typescript/arrow';

const layout = schema([field('id', 'uint64', false)]);
const ids = fromColumns({ id: [15n, 16n, 17n] });
const source = () => ipcChunks(ids, layout, { batchSize: 2 });
const plan = fromIPCStream(layout, source);

for await (const batch of plan.batches()) {
  console.log(batch.column('id').toArray()); // [15n, 16n] then [17n]
}
```

The source factory receives the execution context, including the query's
`signal`. Closing the iterator early releases the upstream scan. The writer
accepts `compression` and `dictionaryColumns` alongside execution options.

## Choose an output schema

- `toArrow(plan, schema?, options?)` resolves to a table.
- `toIPC(plan, schema?, options?)` resolves to a complete IPC stream by default.
  Set `format: 'file'` for a file with a footer.
- `ipcChunks(plan, schema, options?)` yields chunks of a stream and keeps
  output encoding incremental.

A direct Arrow scan keeps its schema, including field and schema metadata.
For a transformed plan, inference examines all result batches together.
Pass-through columns keep their physical Arrow types when the underlying
vectors agree. Computed values follow Arrow TypeScript inference, including
Float64 for JavaScript numbers and Int64 for bigints. Empty output and
all-null computed columns infer the Arrow null type. Pass an explicit schema
to fix widths, timestamp units, decimal scales and nullability for every batch.
