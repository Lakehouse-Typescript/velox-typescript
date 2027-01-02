import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PlanBuilder,
  FlatVector,
  ConstantVector,
  RowVector,
  LazyVector,
  VeloxError,
  agg,
  col,
  fromColumns,
  fromRows,
  lit,
  scan,
  scalar,
  values,
  win,
} from 'velox-typescript';
import { VeloxError as ErrorExport } from 'velox-typescript/errors';

test('filter reuses encoded predicates and shared calls while preserving row errors', async () => {
  let calls = 0;
  const even = scalar(
    'even',
    (n) => {
      calls++;
      return n % 2 === 0;
    },
    { deterministic: true },
  );
  const encoded = new FlatVector([2, 3]).take([1, 0, null, 0, 1, null]);
  const input = fromColumns({ x: encoded, y: new ConstantVector(2, 6) });
  assert.deepEqual(await input.filter(even(col('x'))).toRows(), [
    { x: 2, y: 2 },
    { x: 2, y: 2 },
  ]);
  assert.equal(calls, 2);
  assert.equal((await input.filter(even(col('y'))).toRows()).length, 6);
  assert.equal(calls, 3);
  const plain = fromColumns({ x: [1, 2, 3, 4] });
  const shared = even(col('x'));
  assert.deepEqual(await plain.filter(shared.and(shared)).toRows(), [{ x: 2 }, { x: 4 }]);
  assert.equal(calls, 7);
  await assert.rejects(
    fromColumns({ x: [2, 'oops'] })
      .filter(col('x').gt(1))
      .toRows(),
    {
      code: 'TYPE',
      message: /at row 1/,
    },
  );
});

test('grouping distinguishes strings that resemble structural keys and filtered counts', async () => {
  const keys = ['', '\0', '\0\0', '\0[dn]', '\0[d1;]', [1], [1], 'x', 'x'];
  const result = await fromColumns({ key: keys, flag: keys.map((_, i) => i % 2 === 0) })
    .aggregate(['key'], { count: agg.count().filter(col('flag')) })
    .toRows({ batchSize: 3 });
  assert.deepEqual(
    result.map((r) => r.key),
    [...keys.slice(0, 6), 'x'],
  );
  assert.deepEqual(
    result.map((r) => r.count),
    [1, 0, 1, 0, 1, 1, 1],
  );
});

test('typed plan operations compose across batch boundaries and are reusable', async () => {
  const input = fromRows([
    { id: 1, city: 'Oslo', units: 3, price: 4 },
    { id: 2, city: 'York', units: 2, price: 5 },
    { id: 3, city: 'Oslo', units: 2, price: 8 },
    { id: 4, city: 'Bath', units: 1, price: 3 },
  ]);
  const query = input
    .filter((c) => c.units.gt(1))
    .project((c) => ({ city: c.city, sales: c.units.mul(c.price) }))
    .aggregate(['city'], (c) => ({ total: agg.sum(c.sales), orders: agg.count() }))
    .window({ orderBy: [col('total').desc()] }, { rank: win.rank() })
    .orderBy('rank');
  const expected = [
    { city: 'Oslo', total: 28, orders: 2, rank: 1 },
    { city: 'York', total: 10, orders: 1, rank: 2 },
  ];
  const [analysis, batch, rows] = await Promise.all([
    query.analyze({ batchSize: 1 }),
    query.execute({ batchSize: 3 }),
    query.toRows(),
  ]);
  assert.deepEqual(analysis.rows, expected);
  assert.deepEqual(batch.toRows(), expected);
  assert.deepEqual(rows, expected);
  assert.deepEqual(
    analysis.stats.map((s) => [s.operator, s.inputRows, s.outputRows, s.outputBatches]),
    [
      ['OrderBy', 2, 2, 2],
      ['Window', 2, 2, 2],
      ['Aggregation', 3, 2, 2],
      ['Project', 3, 3, 3],
      ['Filter', 4, 3, 3],
      ['Values', 0, 4, 4],
    ],
  );
  assert.ok(analysis.stats.every((s) => s.elapsedMs >= 0));
  assert.match(analysis.plan, /Aggregation by \[city\] total = sum\(sales\)/);
  assert.equal(input.names.length, 4);
  assert.equal(ErrorExport, VeloxError);
});

test('scan is pull-based, closes early and limit(0) skips opening the source', async () => {
  let reads = 0,
    closes = 0,
    opens = 0;
  const q = scan(['id'], async function* ({ batchSize }) {
    opens++;
    assert.equal(batchSize, 2);
    try {
      for (let i = 0; i < 20; i += 2) {
        reads++;
        yield new RowVector({ id: [i, i + 1] });
      }
    } finally {
      closes++;
    }
  });
  const options = { batchSize: 2 };
  assert.deepEqual(await q.limit(0).toRows(options), []);
  assert.deepEqual(await q.topN(0, 'id').toRows(options), []);
  assert.equal(opens, 0);
  assert.deepEqual(await q.limit(3, 1).toRows(options), [{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.deepEqual([opens, reads, closes], [1, 2, 1]);
  for await (const row of q.rows(options)) {
    assert.deepEqual(row, { id: 0 });
    break;
  }
  assert.deepEqual([opens, reads, closes], [2, 3, 2]);
});

test('scan catches schema drift, invalid batches, and preserves failure causes', async () => {
  await assert.rejects(scan(['id'], () => [new RowVector({ other: [] })]).toRows(), { code: 'SCHEMA' });
  await assert.rejects(scan([], () => [{}]).toRows(), { code: 'TYPE' });
  const failure = new Error('connection closed');
  await assert.rejects(
    scan([], () => {
      throw failure;
    }).toRows(),
    (error) => error.code === 'EXECUTION' && error.cause === failure,
  );
  const bad = scan(['x'], function* () {
    yield new RowVector({ x: [1] });
    throw failure;
  });
  await assert.rejects(bad.project((c) => ({ y: c.x })).toRows(), { code: 'EXECUTION', cause: failure });
  assert.throws(() => PlanBuilder.values(new RowVector({ a: [] }), new RowVector({ b: [] })), {
    code: 'SCHEMA',
  });
});

test('cancellation releases the source and is checked between slices', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  let closed = 0;
  const q = scan(['x'], function* (ctx) {
    assert.equal(ctx.signal, signal);
    try {
      yield new RowVector({ x: [1, 2, 3, 4] });
    } finally {
      closed++;
    }
  });
  const batches = q.batches({ signal, batchSize: 2 })[Symbol.asyncIterator]();
  assert.deepEqual((await batches.next()).value.toRows(), [{ x: 1 }, { x: 2 }]);
  controller.abort('cancelled by caller');
  await assert.rejects(batches.next(), { code: 'CANCELLED', cause: 'cancelled by caller' });
  assert.equal(closed, 1);
  await assert.rejects(q.limit(0).toRows({ signal }), { code: 'CANCELLED' });
});

test('fields and expressions are validated before scanning, even on empty input', async () => {
  const empty = fromRows([], ['id', 'x']);
  for (const build of [
    () => empty.filter(col('q')),
    () => empty.project({ y: col('z') }),
    () => empty.orderBy('z'),
    () => empty.aggregate(['x'], { x: agg.count() }),
    () => empty.aggregate([], { n: agg.sum('missing') }),
    () => empty.window({}, { id: win.rank() }),
    () => empty.select('id', 'id'),
    () => empty.distinct(['missing']),
  ])
    assert.throws(build, { code: 'SCHEMA' });
  for (const build of [
    () => empty.limit(-1),
    () => empty.orderBy([]),
    () => empty.filter(null),
    () => empty.topN(1.1, 'id'),
    () => empty.orderBy(col('id').asc('bad')),
  ])
    assert.throws(build, { code: 'INVALID_ARGUMENT' });
  await assert.rejects(empty.toRows({ batchSize: 0 }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(empty.toRows({ maxBufferedRows: -1 }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(
    fromColumns({ a: [1] })
      .filter(col('a'))
      .toRows(),
    { code: 'TYPE' },
  );
  assert.deepEqual((await empty.select('id').execute()).names, ['id']);
  assert.deepEqual(
    await fromRows([{}, {}])
      .project({ value: lit(7) })
      .toRows(),
    [{ value: 7 }, { value: 7 }],
  );
  assert.deepEqual(
    await fromColumns({ a: [1, 2, 3] })
      .select()
      .toRows(),
    [{}, {}, {}],
  );
});

test('projection preserves lazy inputs and arbitrary column names, including after slicing', async () => {
  let loads = 0;
  const batch = new RowVector({
    ['__proto__']: [1, 2, 3],
    constructor: [4, 5, 6],
    cold: new LazyVector(3, () => {
      loads++;
      return [3, 4, 5];
    }),
  });
  const q = values(batch)
    .filter((c) => c.__proto__.gt(1))
    .select('constructor', '__proto__');
  assert.deepEqual(await q.toRows({ batchSize: 2 }), [
    { constructor: 5, ['__proto__']: 2 },
    { constructor: 6, ['__proto__']: 3 },
  ]);
  assert.equal(loads, 0);
  const spec = { value: col('constructor') };
  const projected = q.project(spec);
  spec.value = lit('changed');
  assert.deepEqual(await projected.toRows(), [{ value: 5 }, { value: 6 }]);
});

test('buffer guard applies to retained rows or keys, across batches', async () => {
  const q = fromColumns({ id: [1, 2, 3, 4, 5] });
  const options = { batchSize: 1, maxBufferedRows: 2 };
  for (const blocked of [
    q.orderBy('id'),
    q.window({}, { n: win.rank() }),
    q.distinct(),
    q.aggregate(['id'], {}),
    q.hashJoin(q, ['id']),
    q.intersect(q),
  ])
    await assert.rejects(blocked.toRows(options), { code: 'RESOURCE_LIMIT' });
  assert.equal((await q.topN(2, 'id').analyze(options)).stats[0].peakBufferedRows, 2);
  assert.equal((await q.limit(3).toRows({ ...options, maxBufferedRows: 0 })).length, 3);
});

test('bounded top N equals stable sort including ties, nulls, NaNs and multiple keys', async () => {
  let seed = 891;
  function rand(n) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  }
  const pool = [0, 1, 1, -1, NaN, Infinity, -Infinity, null, -0];
  for (const size of [0, 1, 17, 137]) {
    const q = fromRows(
      Array.from({ length: size }, (_, id) => ({ id, x: pool[rand(pool.length)], y: rand(3) })),
      ['id', 'x', 'y'],
    );
    for (const sort of [
      [col('x').desc('first'), 'y'],
      [col('x').asc(), col('y').desc()],
    ]) {
      const all = await q.orderBy(sort).toRows();
      for (const count of [1, 3, 11, 200])
        assert.deepEqual(await q.topN(count, sort).toRows({ batchSize: 7 }), all.slice(0, count));
    }
  }
  const words = fromColumns({ x: ['😀', '\ue000', '𐀀', 'a', '💡'] });
  assert.deepEqual(
    (await words.orderBy('x').toRows()).map((r) => r.x),
    ['a', '\ue000', '𐀀', '💡', '😀'],
  );
  await assert.rejects(
    fromColumns({ v: [1, 1n] })
      .orderBy('v')
      .toRows(),
    { code: 'TYPE' },
  );
});

test('set and multiset operations honor null-safe equality and duplicates', async () => {
  const left = fromColumns({ x: [1, null, 1, 2, null, 2, 3] });
  const right = fromColumns({ x: [2, 1, 1, null, 4] });
  const get = async (q) => (await q.toRows({ batchSize: 2 })).map((x) => x.x);
  assert.deepEqual(await get(left.unionAll(right)), [1, null, 1, 2, null, 2, 3, 2, 1, 1, null, 4]);
  assert.deepEqual(await get(left.union(right)), [1, null, 2, 3, 4]);
  assert.deepEqual(await get(left.intersect(right)), [1, null, 2]);
  assert.deepEqual(await get(left.intersect(right, true)), [1, null, 1, 2]);
  assert.deepEqual(await get(left.except(right)), [3]);
  assert.deepEqual(await get(left.except(right, true)), [null, 2, 3]);
  assert.throws(() => left.union(fromColumns({ y: [1] })), { code: 'SCHEMA' });
});

test('nested keys are structural and tuple boundaries and physical types are distinct', async () => {
  const variants = [
    1,
    1n,
    '1',
    true,
    [1],
    { v: 1 },
    new Date(1),
    new Uint8Array([1]),
    null,
    new Map([['x', 1]]),
    NaN,
    0,
  ];
  const q = fromColumns({ k: [...variants, ...variants, -0] });
  assert.deepEqual(
    (await q.distinct().toRows()).map((r) => r.k),
    variants,
  );
  assert.equal(
    (
      await fromColumns({
        k: [
          { a: 1, b: 2 },
          { b: 2, a: 1 },
        ],
      })
        .distinct()
        .toRows()
    ).length,
    1,
  );
  assert.equal(
    (
      await fromColumns({ x: ['a|b', 'a', 'a'], y: ['c', 'b|c', 'b|c'] })
        .distinct()
        .toRows()
    ).length,
    2,
  );
  const cycle = [];
  cycle.push(cycle);
  for (const v of [cycle, Symbol('x'), new Set(), new Date(NaN)])
    await assert.rejects(
      fromColumns({ v: [v] })
        .distinct()
        .toRows(),
      { code: 'TYPE' },
    );
});

test('unnest handles empty and null arrays, ordinality and output batching', async () => {
  const q = fromColumns({ key: [1, 2, 3], xs: [[null, 'x', 'y'], null, []] });
  assert.deepEqual(await q.unnest('xs').toRows(), [
    { key: 1, xs: null },
    { key: 1, xs: 'x' },
    { key: 1, xs: 'y' },
  ]);
  const result = await q.unnest('xs', 'item', { outer: true, ordinality: 'n' }).analyze({ batchSize: 2 });
  assert.deepEqual(result.rows, [
    { key: 1, item: null, n: 1 },
    { key: 1, item: 'x', n: 2 },
    { key: 1, item: 'y', n: 3 },
    { key: 2, item: null, n: null },
    { key: 3, item: null, n: null },
  ]);
  assert.equal(result.stats[0].outputBatches, 3);
  assert.throws(() => q.unnest('xs', 'key'), { code: 'SCHEMA' });
  await assert.rejects(q.unnest('key').toRows(), { code: 'TYPE' });
});

test('TopN gathers payload lazily and INTERSECT stores only build keys', async () => {
  const q = fromColumns({
    k: [5, 2, 3, 1],
    x: new LazyVector(4, () => {
      throw new Error('unused');
    }),
  });
  assert.deepEqual(await q.topN(2, 'k').select('k').toRows({ batchSize: 2 }), [{ k: 1 }, { k: 2 }]);
  const intersection = q.select('k').intersect(fromColumns({ k: [2] }));
  assert.deepEqual(await intersection.toRows({ maxBufferedRows: 1 }), [{ k: 2 }]);
});

test('row iteration sees an abort before reading another row of the same batch', async () => {
  const controller = new AbortController();
  const rows = fromColumns({ x: [1, 2, 3] }).rows({ signal: controller.signal });
  assert.deepEqual((await rows.next()).value, { x: 1 });
  controller.abort();
  await assert.rejects(rows.next(), { code: 'CANCELLED' });
});

test('ordering handles prefix strings, dates, byte arrays and nested nullable arrays', async () => {
  const cases = [
    ['🥝', '🥝a', '🥝ab', '🥝b'],
    [new Date(-1), new Date(0), new Date(500)],
    [new Uint8Array(), Uint8Array.of(0, 255), Uint8Array.of(1), Uint8Array.of(255)],
    [[], [1], [1, 2], [1, null], [2], [null]],
    [false, true],
  ];
  for (const sorted of cases) {
    const q = fromColumns({ value: sorted.toReversed() });
    assert.deepEqual(
      (await q.orderBy('value').toRows()).map((r) => r.value),
      sorted,
    );
    assert.deepEqual(
      (await q.topN(2, 'value').toRows()).map((r) => r.value),
      sorted.slice(0, 2),
    );
  }
});

test('limit offsets cross batches and skip trailing empty results', async () => {
  const q = fromColumns({ x: [1, 2, 3, 4, 5] });
  assert.deepEqual(await q.limit(3, 3).toRows({ batchSize: 1 }), [{ x: 4 }, { x: 5 }]);
  assert.deepEqual(await q.limit(2, 5).toRows({ batchSize: 2 }), []);
});

test('nonfinite totals retain IEEE arithmetic and malformed window specs fail at bind time', async () => {
  const q = fromColumns({ x: [Infinity, 1, -Infinity] });
  const total = { n: agg.sum('x') };
  assert.deepEqual(await q.limit(2).aggregate([], total).toRows(), [{ n: Infinity }]);
  assert.deepEqual(await q.aggregate([], total).toRows(), [{ n: NaN }]);
  assert.throws(() => q.window({}, { wrong: col('x') }), { code: 'INVALID_ARGUMENT' });
});

test('single-key joins, groups and sets agree across primitive and structural keys', async () => {
  const keys = [0, NaN, 1, 1n, true, '1', '[]', [], 'D0;', new Date(0), 'n', null];
  const right = fromColumns({ k: keys, id: keys.map((_, i) => i) });
  const left = fromColumns({ k: [-0, ...keys.slice(1)] });
  const options = { batchSize: 3 };
  const joined = await left.hashJoin(right, ['k'], { nullsEqual: true }).toRows(options);
  assert.deepEqual(
    joined.map((r) => r.id),
    keys.map((_, i) => i),
  );
  assert.equal((await left.hashJoin(right, ['k']).toRows(options)).length, keys.length - 1);
  assert.deepEqual(await left.except(right.select('k')).toRows(options), []);
  const groups = await fromColumns({ k: [...keys, ...keys, -0] })
    .aggregate(['k'], { n: agg.count() })
    .toRows(options);
  assert.deepEqual(
    groups,
    keys.map((k, i) => ({ k, n: i === 0 ? 3 : 2 })),
  );
});
