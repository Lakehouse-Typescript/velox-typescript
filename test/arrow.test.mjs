import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RecordBatch,
  Table,
  decimal,
  dictionaryFromArray,
  field,
  list,
  readIPCStream,
  schema,
  tableFromArrays,
  tableFromIPC,
  tableToIPC,
  timestamp,
} from 'arrow-typescript';
import { RowVector, col, fromColumns, fromRows, scan, values } from '../dist/index.js';
import { fromArrow, fromIPC, fromIPCStream, ipcChunks, toArrow, toIPC } from '../dist/arrow.js';

const orders = schema(
  [
    field('id', 'uint64', false, { kind: 'key' }),
    field('city', 'utf8'),
    field('amount', decimal(12, 2)),
    field('at', timestamp('ms', 'UTC')),
    field('tags', list('utf8')),
  ],
  { source: 'example' },
);
const table = tableFromArrays(
  {
    id: [1n, 2n, 3n, 4n, 2n ** 63n],
    city: dictionaryFromArray(['Bonn', 'Oslo', null, 'Lima', 'Oslo']),
    amount: [100n, null, 300n, 400n, 500n],
    at: [1n, 2n, -1n, 3n, 4n],
    tags: [['x'], ['a', null], null, [], ['b']],
  },
  orders,
);

test('Arrow tables and batches share source columns and retain their schema', async () => {
  const source = fromArrow(table);
  const result = await toArrow(source);
  assert.deepEqual(result.schema, orders);
  assert.equal(result.batches[0].columns[1], table.batches[0].columns[1]);
  assert.deepEqual(result.toArray(), table.toArray());
  const batch = await fromArrow(table.batches[0]).execute();
  assert.deepEqual(batch.toRows(), table.toArray());
  assert.throws(() => batch.column('id').get(5), { code: 'BOUNDS' });
  assert.throws(() => batch.column('id').slice(-1), { code: 'BOUNDS' });
  assert.equal(batch.column('id').slice(0), batch.column('id'));
  assert.deepEqual(await source.filter(col('city').eq('Oslo')).select('amount').toRows(), [
    { amount: null },
    { amount: 500n },
  ]);
  const sliced = await toArrow(source.limit(3, 1), orders, { batchSize: 2 });
  assert.deepEqual(sliced.toArray(), table.slice(1, 4).toArray());
  assert.equal(sliced.batches[0].columns[0].buffers[1].buffer, table.batches[0].columns[0].buffers[1].buffer);
});

test('IPC file and stream round trips retain nested values, projections, nulls and dictionary entries', async () => {
  for (const format of ['file', 'stream']) {
    const bytes = await toIPC(fromArrow(table), undefined, {
      format,
      batchSize: 2,
      compression: 'lz4',
      dictionaryColumns: ['city'],
    });
    const restored = tableFromIPC(bytes);
    assert.deepEqual(restored.schema, orders);
    assert.deepEqual(
      restored.batches.map((b) => b.numRows),
      [2, 2, 1],
    );
    assert.deepEqual(restored.toArray(), table.toArray());
    const padded = new Uint8Array(bytes.length + 12);
    padded.set(bytes, 7);
    const projected = fromIPC(padded.subarray(7, 7 + bytes.length), { columns: ['city', 'id'] });
    assert.deepEqual(await projected.toRows(), table.select(['city', 'id']).toArray());
    assert.deepEqual(await projected.limit(1).toRows(), [table.select(['city', 'id']).get(0)]);
    const rowsOnly = fromIPC(Uint8Array.from(bytes).buffer, { columns: [] });
    assert.deepEqual(
      await rowsOnly.toRows(),
      Array.from({ length: 5 }, () => ({})),
    );
    assert.equal((await toArrow(rowsOnly)).numRows, 5);
  }
});

test('schema inference looks past null and empty list batches in one scan', async () => {
  let scans = 0;
  const data = scan(['i', 's', 'tags', 'missing'], function* () {
    scans++;
    yield new RowVector({ i: [null], s: [null], tags: [[]], missing: [null] });
    yield new RowVector({ i: [1n, 2n], s: ['ok', null], tags: [['x'], null], missing: [null, null] });
  });
  const result = await toArrow(data);
  assert.equal(scans, 1);
  assert.deepEqual(
    result.schema.fields.map((f) => f.type),
    ['int64', 'utf8', list('utf8'), 'null'],
  );
  assert.deepEqual(
    result.batches.map((b) => b.numRows),
    [1, 2],
  );
  assert.deepEqual(tableFromIPC(tableToIPC(result)).toArray(), [
    { i: null, s: null, tags: [], missing: null },
    { i: 1n, s: 'ok', tags: ['x'], missing: null },
    { i: 2n, s: null, tags: null, missing: null },
  ]);
  const typed = await toArrow(fromColumns({ i: [1, 2] }), schema([field('i', 'int32', false)]));
  assert.equal(typed.getChild('i').type, 'int32');
});

test('empty output retains names, declared types, and zero-column row counts', async () => {
  const empty = fromArrow(new Table(orders, []));
  assert.deepEqual((await toArrow(empty)).schema, orders);
  assert.deepEqual((await toArrow(fromIPC(await toIPC(empty)))).schema, orders);
  const filtered = fromArrow(table).limit(0);
  assert.deepEqual((await toArrow(filtered, orders)).schema, orders);
  const inferred = await toArrow(filtered);
  assert.deepEqual(
    inferred.schema.fields.map((f) => f.name),
    filtered.names,
  );
  assert.ok(inferred.schema.fields.every((f) => f.type === 'null'));
  const onlyRows = values(new RowVector({}, 3));
  assert.equal((await toArrow(onlyRows)).numRows, 3);
  assert.deepEqual(await fromIPC(await toIPC(onlyRows)).toRows(), [{}, {}, {}]);
  const noColumns = new RecordBatch(schema([]), [], 4);
  assert.equal((await fromArrow(noColumns).execute()).length, 4);
});

test('fragmented IPC stream sources can be executed repeatedly with a projected schema', async () => {
  let reads = 0;
  const selected = table.select(['id', 'city']);
  const query = fromIPCStream(
    selected.schema,
    async function* () {
      reads++;
      for await (const chunk of ipcChunks(fromArrow(table), orders, {
        batchSize: 2,
        dictionaryColumns: ['city'],
      })) {
        for (let i = 0; i < chunk.length; i += 11) yield chunk.subarray(i, i + 11);
      }
    },
    { columns: ['id', 'city'] },
  );
  assert.equal(reads, 0);
  assert.deepEqual(await query.toRows(), selected.toArray());
  assert.deepEqual((await toArrow(query)).toArray(), selected.toArray());
  assert.equal(reads, 2);
  const chunks = [];
  for await (const chunk of ipcChunks(fromRows([], ['id', 'city']), selected.schema)) chunks.push(chunk);
  const empty = tableFromIPC(Buffer.concat(chunks));
  assert.equal(empty.numRows, 0);
  assert.deepEqual(empty.schema, selected.schema);
});

test('IPC streaming propagates early close and cancellation to the scan', async () => {
  const expected = schema([field('id', 'int32')]);
  let opened = 0,
    closed = 0,
    pulled = 0;
  const source = scan(['id'], function* () {
    opened++;
    try {
      for (let i = 0; i < 10; i++) {
        pulled++;
        yield new RowVector({ id: [i] });
      }
    } finally {
      closed++;
    }
  });
  const chunks = ipcChunks(source, expected);
  const header = await chunks.next();
  assert.equal(header.done, false);
  assert.equal(opened, 0);
  await chunks.return();
  for await (const batch of readIPCStream(ipcChunks(source, expected))) {
    assert.deepEqual(batch.toArray(), [{ id: 0 }]);
    break;
  }
  assert.deepEqual({ opened, closed, pulled }, { opened: 1, closed: 1, pulled: 1 });
  const signal = AbortSignal.abort('stop');
  await assert.rejects(ipcChunks(source, expected, { signal }).next(), { code: 'CANCELLED' });
  await assert.rejects(toIPC(source, expected, { signal }), { code: 'CANCELLED' });
  assert.equal(opened, 1);
});

test('Arrow errors identify invalid IPC, schema drift and incompatible values', async () => {
  assert.throws(() => fromIPC(new Uint8Array([1])), { code: 'IO' });
  assert.throws(() => fromIPC(tableToIPC(table), { maxMetadataBytes: 1 }), { code: 'IO' });
  const source = fromRows([{ n: 1 }]);
  await assert.rejects(toIPC(source, undefined, { format: 'text' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(toIPC(source, undefined, { dictionaryColumns: ['missing'] }), { code: 'IO' });
  await assert.rejects(toArrow(source, schema([field('v', 'int32')])), { code: 'SCHEMA' });
  await assert.rejects(toArrow(source, schema([field('n', 'utf8')])), { code: 'SCHEMA' });
  await assert.rejects(toArrow(fromColumns({ n: [1, 'a'] })), { code: 'SCHEMA' });
  await assert.rejects(toArrow(fromRows([{ n: null }]), schema([field('n', 'int32', false)])), {
    code: 'SCHEMA',
  });
  const mismatch = fromIPCStream(schema([field('id', 'float64')]), () => [tableToIPC(table)]);
  await assert.rejects(mismatch.toRows(), { code: 'SCHEMA' });
  const malformed = fromIPCStream(orders, () => [new Uint8Array([1])]);
  await assert.rejects(malformed.toRows(), { code: 'IO' });
});

test('filtered and sorted Arrow columns retain unsigned, decimal and timestamp types', async () => {
  const query = fromArrow(table)
    .filter(col('id').gt(1n))
    .orderBy(col('id').desc())
    .select('id', 'amount', 'at')
    .limit(3);
  const result = await toArrow(query, undefined, { batchSize: 2 });
  assert.deepEqual(
    result.schema.fields.map((f) => f.type),
    [orders.fields[0].type, orders.fields[2].type, orders.fields[3].type],
  );
  assert.deepEqual(result.getChild('id').toArray(), [2n ** 63n, 4n, 3n]);
  assert.deepEqual(tableFromIPC(tableToIPC(result)).toArray(), await query.toRows());
  const selection = await toArrow(fromArrow(table).select('id'));
  assert.equal(selection.getChild('id'), table.getChild('id'));
});

test('file and batch metadata survive an Arrow scan and IPC rewrite', async () => {
  const batch = new RecordBatch(orders, table.batches[0].columns, table.numRows, { batch: 'news' });
  const annotated = new Table(orders, [batch], { source: 'cities' });
  const plan = fromIPC(tableToIPC(annotated, 'file'));
  const bytes = await toIPC(plan, undefined, { format: 'file', batchSize: 2 });
  const result = tableFromIPC(bytes);
  assert.deepEqual(result.fileMetadata, annotated.fileMetadata);
  for (const part of result.batches) assert.deepEqual(part.metadata, batch.metadata);
});
