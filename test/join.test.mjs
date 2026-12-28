import test from 'node:test';
import assert from 'node:assert/strict';
import { fromColumns, fromRows, col, lit, scan } from 'velox-typescript';

const orders = fromColumns({ id: [1, 2, 3, 4], k: ['a', 'a', 'b', null], cost: [10, 20, 30, 40] });
const lookup = fromColumns({ k: ['a', 'a', 'c', null], limit: [15, 18, 33, 45] });
const matches = async (q) => (await q.toRows({ batchSize: 1 })).map((row) => [row.id, row.limit]);

test('residual conditions decide matches and unmatched rows on both sides', async () => {
  const options = { filter: col('cost').gt(col('limit')) };
  const run = (type) => matches(orders.hashJoin(lookup, ['k'], { ...options, type }));
  const matched = [
    [2, 15],
    [2, 18],
  ];
  const left = [[1, null], ...matched, [3, null], [4, null]];
  const right = [
    [null, 33],
    [null, 45],
  ];
  assert.deepEqual(await run('inner'), matched);
  assert.deepEqual(await run('left'), left);
  assert.deepEqual(await run('right'), [...matched, ...right]);
  assert.deepEqual(await run('full'), [...left, ...right]);
  assert.deepEqual(await run('semi'), [[2, undefined]]);
  assert.deepEqual(await run('anti'), [
    [1, undefined],
    [3, undefined],
    [4, undefined],
  ]);
  assert.deepEqual(await matches(orders.hashJoin(lookup, ['k'], { nullsEqual: true })), [
    [1, 15],
    [1, 18],
    [2, 15],
    [2, 18],
    [4, 45],
  ]);
  assert.deepEqual(await matches(orders.hashJoin(lookup, ['k'], { type: 'left', filter: lit(null) })), [
    [1, null],
    [2, null],
    [3, null],
    [4, null],
  ]);
  await assert.rejects(matches(orders.hashJoin(lookup, ['k'], { filter: lit(1) })), { code: 'TYPE' });
});

test('many-to-many joins preserve duplicates, left order and output batch bounds', async () => {
  const left = fromColumns({ id: [1, 2], k: [0, 0] });
  const right = fromColumns({ rid: Array.from({ length: 37 }, (_, i) => i), k: Array(37).fill(0) });
  const query = left.hashJoin(right, ['k']);
  const batches = await Array.fromAsync(query.batches({ batchSize: 3 }));
  assert.ok(batches.every((b) => b.length > 0 && b.length <= 3));
  assert.deepEqual(
    batches.flatMap((b) => b.toRows()),
    [1, 2].flatMap((id) => Array.from({ length: 37 }, (_, rid) => ({ id, k: 0, rid, 'right.k': 0 }))),
  );
  assert.deepEqual(
    (await query.analyze()).stats.map((s) => [s.operator, s.inputRows, s.outputRows]),
    [
      ['HashJoin', 39, 74],
      ['Values', 0, 2],
      ['Values', 0, 37],
    ],
  );
  const cross = left.crossJoin(right.limit(2));
  assert.deepEqual(
    (await cross.toRows()).map((x) => [x.id, x.rid]),
    [
      [1, 0],
      [1, 1],
      [2, 0],
      [2, 1],
    ],
  );
});

test('null-aware anti join follows three-valued NOT IN semantics, including empty build', async () => {
  const anti = { type: 'anti', nullAware: true };
  const ids = async (right) => (await orders.hashJoin(right, ['k'], anti).toRows()).map((x) => x.id);
  assert.deepEqual(await ids(lookup), []);
  assert.deepEqual(await ids(lookup.limit(2)), [3]);
  assert.deepEqual(await ids(lookup.limit(0)), [1, 2, 3, 4]);
  const never = scan(['k'], () => {
    throw new Error('unexpected probe');
  });
  assert.deepEqual(await never.hashJoin(lookup, ['k'], anti).toRows(), []);
  for (const options of [
    { nullAware: true },
    { ...anti, nullsEqual: true },
    { ...anti, filter: lit(true) },
    { type: 'bad' },
  ])
    assert.throws(() => orders.hashJoin(lookup, ['k'], options), { code: 'INVALID_ARGUMENT' });
});

test('empty inputs retain names and null-extend the missing side', async () => {
  const full = { type: 'full' };
  const one = orders.limit(1),
    none = orders.limit(0);
  assert.deepEqual(await one.hashJoin(lookup.limit(0), ['k'], full).toRows(), [
    { id: 1, k: 'a', cost: 10, 'right.k': null, limit: null },
  ]);
  assert.deepEqual(await none.hashJoin(lookup.limit(1), ['k'], full).toRows(), [
    { id: null, k: null, cost: null, 'right.k': 'a', limit: 15 },
  ]);
  assert.deepEqual((await none.hashJoin(lookup.limit(0), ['k'], full).execute()).names, [
    'id',
    'k',
    'cost',
    'right.k',
    'limit',
  ]);
});

test('composite typed keys, aliases, field conflicts and binding errors', async () => {
  const probe = fromColumns({ a: ['x', 'x', 'x'], b: [1, 1n, '1'] });
  const build = fromRows([{ a: 'x', id: 1n, label: 'bigint' }]);
  const p = probe.hashJoin(build, { a: 'a', b: 'id' }, { rightPrefix: 'dim_' });
  assert.deepEqual(await p.toRows(), [{ a: 'x', b: 1n, dim_a: 'x', dim_id: 1n, dim_label: 'bigint' }]);
  assert.throws(() => probe.hashJoin(build, ['bad']), { code: 'SCHEMA' });
  assert.throws(() => probe.hashJoin(build, ['a'], { rightPrefix: '' }), { code: 'SCHEMA' });
  assert.throws(() => probe.hashJoin(build, []), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => probe.hashJoin(build, ['a'], { filter: col('x') }), { code: 'SCHEMA' });
});

test('existence joins stop at the first match across batch sizes', async () => {
  const left = fromColumns({ k: [1] });
  const right = fromColumns({ k: [1, 1], v: [1n, 0n] });
  for (const batchSize of [1, 2, 10])
    for (const type of ['semi', 'anti']) {
      const q = left.hashJoin(right, ['k'], { type, filter: lit(1n).div(col('v')).gt(0n) });
      assert.deepEqual(await q.toRows({ batchSize }), type === 'semi' ? [{ k: 1 }] : []);
    }
});

test('invalid JavaScript join inputs fail before opening either source', () => {
  for (const keys of [null, 'k', { k: undefined }])
    assert.throws(() => orders.hashJoin(lookup, keys), { code: 'INVALID_ARGUMENT' });
  for (const options of [{ filter: 'k' }, { nullsEqual: 'yes' }, { nullAware: 0 }, { rightPrefix: 2 }])
    assert.throws(() => orders.hashJoin(lookup, ['k'], options), { code: 'INVALID_ARGUMENT' });
});
