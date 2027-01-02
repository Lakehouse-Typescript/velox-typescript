import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readParquet, writeParquet } from 'parquet-typescript';
import { fromRows, agg } from 'velox-typescript';
import { fromParquet, parquetChunks, toParquet } from 'velox-typescript/parquet';

const schema = [
  { name: 'id', type: 'long', required: true },
  { name: 'city', type: 'string' },
  { name: 'units', type: 'int' },
];
const rows = [
  { id: 9007199254740993n, city: 'Köln', units: 12 },
  { id: 3n, city: '東京', units: 7 },
  { id: 4n, city: 'Köln', units: null },
];
const bytes = writeParquet(schema, rows);

test('Parquet batches preserve projection order, retained values and zero-column cardinality', async () => {
  const ints = Array.from({ length: 2051 }, (_, id) => ({ id, units: id % 17 }));
  const data = writeParquet(
    ['id', 'units'].map((name) => ({ name, type: 'int', required: true })),
    ints,
    { compression: 'snappy' },
  );
  const input = await fromParquet(data, { columns: ['units', 'id'] });
  const batches = await Array.fromAsync(input.batches({ batchSize: 257 }));
  assert.ok(batches.every((b) => b.length <= 257 && b.length > 0));
  assert.deepEqual(batches[0].names, ['units', 'id']);
  assert.deepEqual(
    batches.flatMap((b) => [...b]),
    ints,
  );
  assert.deepEqual(await input.limit(3, 256).toRows({ batchSize: 257 }), ints.slice(256, 259));
  const empty = await fromParquet(data, { columns: [], limit: 13 });
  assert.deepEqual(await empty.aggregate([], { n: agg.count() }).toRows({ batchSize: 5 }), [{ n: 13 }]);
});

test('nested fields keep their parent and filter-only columns stay private', async () => {
  const data = writeParquet(
    [
      { name: 'id', type: 'int', required: true },
      {
        name: 'info',
        type: {
          type: 'struct',
          fields: [
            { name: 'city', type: 'string' },
            { name: 'units', type: 'int' },
          ],
        },
      },
    ],
    rows.map(({ city, units }, id) => ({ id, info: { city, units } })),
  );
  const input = await fromParquet(data, {
    columns: [
      ['info', 'units'],
      ['info', 'city'],
    ],
    filter: { column: 'id', op: 'gte', value: 1 },
  });
  assert.deepEqual(
    await input.toRows({ batchSize: 1 }),
    rows.slice(1).map(({ city, units }) => ({ info: { city, units } })),
  );
});

test('real parquet file, projected reads, filter pushdown, stable typed round trips', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'velox-'));
  try {
    const file = join(folder, 'orders.parquet');
    await writeFile(file, bytes);
    const source = await fromParquet(file);
    assert.deepEqual(source.names, ['id', 'city', 'units']);
    assert.deepEqual(await source.limit(1).toRows({ batchSize: 1 }), rows.slice(0, 1));
    const projected = await fromParquet(pathToFileURL(file), {
      columns: ['id', 'units'],
      filter: { column: 'city', op: 'eq', value: 'Köln' },
    });
    assert.deepEqual(await projected.toRows({ batchSize: 1 }), [
      { id: rows[0].id, units: 12 },
      { id: 4n, units: null },
    ]);
    assert.deepEqual(await source.aggregate(['city'], { total: agg.sum('units') }).toRows(), [
      { city: 'Köln', total: 12 },
      { city: '東京', total: 7 },
    ]);
    const encoded = await toParquet(source, schema, { batchSize: 1, compression: 'snappy' });
    assert.deepEqual(await readParquet(encoded), rows);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('range reads with explicit columns are lazy, and output chunks form a complete file', async () => {
  const ranges = [];
  const read = async (offset, length) => {
    ranges.push([offset, length]);
    return bytes.slice(offset, offset + length);
  };
  const source = await fromParquet({ size: bytes.length, read }, { columns: ['id', 'city', 'units'] });
  assert.equal(ranges.length, 0);
  assert.deepEqual(await source.limit(0).toRows(), []);
  assert.equal(ranges.length, 0);
  const chunks = await Array.fromAsync(parquetChunks(source, schema, { batchSize: 2 }));
  assert.ok(chunks.length > 1);
  assert.ok(ranges.length > 0);
  assert.deepEqual(await (await fromParquet(Buffer.concat(chunks))).toRows(), rows);
  const empty = await toParquet(source.limit(0), schema);
  const emptyPlan = await fromParquet(empty);
  assert.deepEqual(emptyPlan.names, source.names);
  assert.deepEqual(await emptyPlan.toRows(), []);
});

test('parquet schema, I/O and abort errors carry public codes', async () => {
  await assert.rejects(fromParquet(new Uint8Array(4)), { code: 'IO' });
  await assert.rejects(fromParquet(bytes, { columns: ['id', 'id'] }), { code: 'SCHEMA' });
  await assert.rejects(fromParquet(bytes, { signal: AbortSignal.abort() }), { code: 'CANCELLED' });
  const fail = await fromParquet(new Uint8Array(4), { columns: ['id'] });
  await assert.rejects(fail.toRows(), { code: 'IO' });
  const q = fromRows(rows);
  await assert.rejects(toParquet(q, schema.slice(1)), { code: 'SCHEMA' });
  await assert.rejects(toParquet(q, schema, { signal: AbortSignal.abort() }), { code: 'CANCELLED' });
  const later = new AbortController();
  const source = await fromParquet(bytes, { signal: later.signal });
  later.abort();
  await assert.rejects(source.toRows({ signal: new AbortController().signal }), { code: 'CANCELLED' });
});

test('file inputs report directories as I/O errors during inspection and lazy execution', async () => {
  await assert.rejects(fromParquet(tmpdir()), { code: 'IO' });
  const lazy = await fromParquet(tmpdir(), { columns: ['id'] });
  await assert.rejects(lazy.toRows(), { code: 'IO' });
});

test('borrowed readRange snapshots support lazy scans, filter pushdown and reuse', async () => {
  const reads = [];
  const source = {
    size: bytes.byteLength,
    readRange(offset, length, signal) {
      assert.equal(this, source);
      assert.ok(signal && !signal.aborted);
      reads.push([offset, length]);
      const view = Buffer.alloc(length + 1).subarray(1);
      view.set(bytes.subarray(offset, offset + length));
      return view;
    },
    close: assert.fail,
    [Symbol.asyncIterator]: assert.fail,
  };
  const signal = new AbortController().signal;
  const columns = ['id', 'units'];
  const scan = await fromParquet(source, {
    columns,
    filter: { column: 'city', op: 'eq', value: 'Köln' },
    limit: 2,
    signal,
  });
  columns.pop();
  assert.deepEqual(await scan.limit(0).toRows(), []);
  assert.deepEqual(reads, []);
  assert.deepEqual(await scan.toRows({ batchSize: 1 }), [
    { id: rows[0].id, units: 12 },
    { id: 4n, units: null },
  ]);
  assert.ok(reads.length > 0);
  assert.deepEqual(await (await fromParquet(source, { signal })).toRows(), rows);
  assert.deepEqual(await (await fromParquet(Uint8Array.from(bytes).buffer)).toRows(), rows);
});

test('borrowed Parquet sources validate size, lengths and cancellation', async () => {
  await assert.rejects(fromParquet({ size: -1, readRange: assert.fail }), { code: 'IO' });
  for (const data of ['text', new Uint8Array(1), new Uint8Array(bytes.length + 1)]) {
    await assert.rejects(fromParquet({ size: bytes.length, readRange: () => data }), {
      code: 'IO',
      message: /Expected .* Parquet bytes/,
    });
  }
  const controller = new AbortController();
  const source = {
    size: bytes.length,
    async readRange(offset, length, signal) {
      controller.abort();
      assert.ok(signal.aborted);
      return bytes.subarray(offset, offset + length);
    },
  };
  const plan = await fromParquet(source, { columns: ['id'] });
  await assert.rejects(plan.toRows({ signal: controller.signal }), { code: 'CANCELLED' });
});

test('Parquet planning groups sibling field paths under a single output name', async () => {
  const source = { size: 1024, readRange: assert.fail };
  const plan = await fromParquet(source, { columns: [['event', 'id'], ['event', 'city'], 'stamp'] });
  assert.deepEqual(plan.names, ['event', 'stamp']);
  await assert.rejects(fromParquet(source, { columns: [[]] }), { code: 'SCHEMA' });
});
