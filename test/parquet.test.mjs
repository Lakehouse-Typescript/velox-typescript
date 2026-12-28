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
