import assert from 'node:assert/strict';
import test from 'node:test';
import {
  agg,
  Aggregate,
  WindowFunction,
  col,
  fromColumns,
  fromRows,
  lit,
  scalar,
  win,
  values,
  RowVector,
  ConstantVector,
  FlatVector,
} from '../dist/index.js';

test('global empty, grouped empty, all null, and zero-column inputs have distinct cardinalities', async () => {
  const measures = {
    rows: agg.count(),
    n: agg.count('x'),
    truth: agg.countIf('x'),
    total: agg.sum('x'),
    avg: agg.avg('x'),
    any: agg.boolOr('x'),
    items: agg.arrayAgg('x'),
  };
  const empty = fromColumns({ x: [] });
  const global = { rows: 0, n: 0, truth: 0, total: null, avg: null, any: null, items: null };
  assert.deepEqual(await empty.aggregate([], measures).toRows(), [global]);
  assert.deepEqual(await empty.aggregate(['x'], measures).toRows(), []);
  assert.deepEqual(
    await fromColumns({ x: [null, null] })
      .aggregate([], measures)
      .toRows(),
    [{ ...global, rows: 2, items: [null, null] }],
  );
  assert.deepEqual(await fromRows([{}, {}, {}]).aggregate([], { rows: agg.count() }).toRows(), [{ rows: 3 }]);
  assert.deepEqual(await fromRows([]).aggregate([], {}).toRows(), [{}]);
});

test('hash aggregation combines encoded keys across batches and emits first-seen groups', async () => {
  const groups = new FlatVector(['a', 'b']);
  const source = values(
    new RowVector({ g: groups.take([1, null, 0]), x: [2, 3, 5], flag: new ConstantVector(true, 3) }),
    new RowVector({ g: groups.take([0, 1, null]), x: [5, null, 7], flag: [null, false, false] }),
  );
  const query = source.aggregate(['g'], (c) => ({
    rows: agg.count(),
    n: agg.count(c.x),
    truth: agg.countIf(c.flag),
    total: agg.sum(c.x),
    d: agg.sum(c.x).distinct(),
    m: agg.avg(c.x),
    hi: agg.max(c.x),
    lo: agg.min(c.x),
    any: agg.boolOr(c.flag),
    all: agg.boolAnd(c.flag),
  }));
  const expected = [
    { g: 'b', rows: 2, n: 1, truth: 1, total: 2, d: 2, m: 2, hi: 2, lo: 2, any: true, all: false },
    { g: null, rows: 2, n: 2, truth: 1, total: 10, d: 10, m: 5, hi: 7, lo: 3, any: true, all: false },
    { g: 'a', rows: 2, n: 2, truth: 1, total: 10, d: 5, m: 5, hi: 5, lo: 5, any: true, all: true },
  ];
  for (const batchSize of [1, 2, 3, 99]) assert.deepEqual(await query.toRows({ batchSize }), expected);
  const { stats } = await query.analyze({ batchSize: 2 });
  assert.equal(stats[0].outputBatches, 2);
  assert.equal(stats[0].peakBufferedRows, 7);
});

test('filtered aggregates skip excluded expressions and share repeated calculations per row', async () => {
  const seen = [];
  const invert = scalar('invert', (n) => {
    assert.ok(n > 0);
    seen.push(n);
    return 1 / n;
  });
  const reciprocal = invert(col('x'));
  const query = fromColumns({ x: [1, 0, 2, 0], active: [true, null, true, false] }).aggregate([], {
    total: agg.sum(reciprocal).filter('active'),
    n: agg.count(reciprocal).filter('active'),
    inactive: agg.count().filter(col('active').not()),
  });
  assert.deepEqual(await query.toRows(), [{ total: 1.5, n: 2, inactive: 1 }]);
  assert.deepEqual(seen, [1, 2]);
});

test('distinct and group keys preserve structural equality, types, nulls and NaN', async () => {
  const xs = [
    null,
    null,
    0,
    -0,
    0n,
    '0',
    true,
    NaN,
    NaN,
    [1, null],
    [1, null],
    { a: 1, b: 2 },
    { b: 2, a: 1 },
  ];
  const query = fromColumns({ x: xs });
  assert.deepEqual(
    await query
      .aggregate([], {
        n: agg.countDistinct('x'),
        unique: agg.arrayAgg('x').distinct(),
      })
      .toRows(),
    [{ n: 7, unique: [null, 0, 0n, '0', true, NaN, [1, null], { a: 1, b: 2 }] }],
  );
  assert.equal((await query.aggregate(['x'], {}).toRows()).length, 8);
  const keys = fromColumns({ a: ['a|b', 'a', 'a|b'], b: ['c', 'b|c', 'c'] });
  assert.deepEqual(await keys.aggregate(['a', 'b'], { 1: agg.count() }).toRows(), [
    { a: 'a|b', b: 'c', 1: 2 },
    { a: 'a', b: 'b|c', 1: 1 },
  ]);
});

test('ordered aggregates retain the first tie, including a null payload, and compare NaN above infinity', async () => {
  const source = fromColumns({ label: ['a', 'b', null, 'd', 'e'], weight: [null, 1, NaN, NaN, Infinity] });
  assert.deepEqual(
    await source
      .aggregate([], {
        first: agg.arbitrary('label'),
        cheapest: agg.minBy('label', 'weight'),
        richest: agg.maxBy('label', 'weight'),
        lo: agg.min('weight'),
        hi: agg.max('weight'),
      })
      .toRows(),
    [{ first: 'a', cheapest: 'b', richest: null, lo: 1, hi: NaN }],
  );
});

test('numerics preserve bigint sums and variance, and compensate for floating cancellation', async () => {
  const base = 1n << 75n;
  const source = fromColumns({ n: [base, base + 1n, null, base + 2n], x: [1e30, 1, null, -1e30] });
  assert.deepEqual(
    await source
      .aggregate([], (c) => ({
        total: agg.sum(c.n),
        avg: agg.avg(c.n),
        v: agg.variance(c.n),
        sd: agg.stddev(c.n),
        vp: agg.variancePop(c.n),
        sp: agg.stddevPop(c.n),
        x: agg.sum(c.x),
      }))
      .toRows({ batchSize: 1 }),
    [
      {
        total: base * 3n + 3n,
        avg: Number(base),
        v: 1,
        sd: 1,
        vp: 2 / 3,
        sp: Math.sqrt(2 / 3),
        x: 1,
      },
    ],
  );
  assert.deepEqual(
    await source
      .limit(1)
      .aggregate([], {
        sample: agg.variance('n'),
        population: agg.variancePop('n'),
      })
      .toRows(),
    [{ sample: null, population: 0 }],
  );
});

test('integer means round once, including ties and groups above the safe integer range', async () => {
  const b = 1n << 53n;
  const x = [b + 1n, b + 2n, null, b + 1n, -b - 1n, -b - 2n, b, b + 2n, b + 2n, b + 4n];
  const g = [1, 1, 1, 1, 2, 2, 3, 3, 4, 4];
  const a = Number(b);
  const query = fromColumns({ x, g }).aggregate(['g'], {
    mean: agg.avg('x'),
    unique: agg.avg('x').distinct(),
  });
  assert.deepEqual(await query.toRows({ batchSize: 1 }), [
    { g: 1, mean: a + 2, unique: a + 2 },
    { g: 2, mean: -a - 2, unique: -a - 2 },
    { g: 3, mean: a, unique: a },
    { g: 4, mean: a + 4, unique: a + 4 },
  ]);
});

test('sums and averages keep finite balances across overflow, cancellation and subnormal ties', async () => {
  const max = Number.MAX_VALUE;
  const tiny = Number.MIN_VALUE;
  for (const [x, sum, mean] of [
    [[max, max], Infinity, max],
    [[max, max, 5, -max, -max], 5, 1],
    [[1e25, 1e10, 1e-20, -1e10, -1e25], 1e-20, 1e-20 / 5],
    [[tiny, 0], tiny, 0],
    [[-tiny, 0], -tiny, -0],
    [[tiny, 2 * tiny], 3 * tiny, 2 * tiny],
    [[max, max, -Infinity], -Infinity, -Infinity],
    [[1.25, Infinity, -Infinity], NaN, NaN],
  ]) {
    const query = fromColumns({ x }).aggregate([], { sum: agg.sum('x'), mean: agg.avg('x') });
    assert.deepEqual(await query.toRows({ batchSize: 2 }), [{ sum, mean }]);
  }
});

test('dispersion preserves adjacent values and rounds standard deviation in its own units', async () => {
  const huge = 1n << 1200n;
  for (const [x, variance, deviation] of [
    [[1e16, 1e16 + 2], 1, 1],
    [[1e16 + 2, 1e16], 1, 1],
    [[huge + 1n, huge + 3n], 1, 1],
    [[1e308, -1e308], Infinity, 1e308],
    [[1e-200, -1e-200], 0, 1e-200],
    [[Number.MIN_VALUE, -Number.MIN_VALUE], 0, Number.MIN_VALUE],
    [[Infinity, 1], NaN, NaN],
  ]) {
    const query = fromColumns({ x }).aggregate([], {
      v: agg.variancePop('x'),
      s: agg.stddevPop('x'),
      sample: agg.variance('x'),
    });
    assert.deepEqual(await query.toRows(), [{ v: variance, s: deviation, sample: variance * 2 }]);
  }
});

test('sliding numeric summaries match fresh scans after outliers leave each frame', async () => {
  const max = Number.MAX_VALUE;
  const x = [null, max, max, -max, 1, 0.25, 1e-300, 4, Infinity, 5, -Infinity, 0, 3, 7, 11, 13];
  const metrics = {
    total: agg.sum('x'),
    mean: agg.avg('x'),
    sample: agg.stddev('x'),
    population: agg.variancePop('x'),
  };
  const rows = await fromColumns({ x })
    .window({ frame: { type: 'rows', start: -3 } }, metrics)
    .toRows({ batchSize: 2 });
  for (const [i, row] of rows.entries()) {
    const frame = x.slice(Math.max(0, i - 3), i + 1);
    const [expected] = await fromColumns({ x: frame }).aggregate([], metrics).toRows();
    assert.deepEqual(row, { x: x[i], ...expected });
  }
  assert.equal(rows.at(-1).total, 34);
});

test('window sort is stable across batches and writes results to their original rows', async () => {
  const source = fromColumns({ g: [null, 'a', null, 'a', null, 'b'], x: [3, 8, 3, 2, 4, 7] });
  const query = source.window(
    { partitionBy: ['g'], orderBy: ['x'] },
    {
      pos: win.rowNumber(),
      rank: win.rank(),
      dense: win.denseRank(),
      pct: win.percentRank(),
      dist: win.cumeDist(),
      total: agg.sum('x'),
      prev: win.lag('x'),
      next: win.lead('x', 1, -1),
    },
  );
  const rows = await query.toRows({ batchSize: 1 });
  assert.deepEqual(
    rows.map((r) => [r.x, r.pos, r.rank, r.dense, r.pct, r.dist, r.total, r.prev, r.next]),
    [
      [3, 1, 1, 1, 0, 2 / 3, 6, null, 3],
      [8, 2, 2, 2, 1, 1, 10, 2, -1],
      [3, 2, 1, 1, 0, 2 / 3, 6, 3, 4],
      [2, 1, 1, 1, 0, 1 / 2, 2, null, 8],
      [4, 3, 3, 2, 1, 1, 10, 3, -1],
      [7, 1, 1, 1, 0, 1, 7, null, -1],
    ],
  );
  assert.deepEqual(await query.toRows(), rows);
});

test('RANGE uses all peers, ROWS counts physical rows, and absent ordering makes the partition one peer group', async () => {
  const source = fromColumns({ x: [1, 1, null, 2, null] });
  const orderBy = [col('x').desc('first')];
  const query = source
    .window({ orderBy }, { d: agg.count() })
    .window({ orderBy, frame: { type: 'range', start: 0 } }, { peers: agg.count() })
    .window({ orderBy, frame: { type: 'rows', start: 'unbounded' } }, { physical: agg.count() })
    .window({}, { all: agg.count(), r: win.rank() });
  assert.deepEqual(
    (await query.toRows()).map((r) => [r.d, r.peers, r.physical, r.all, r.r]),
    [
      [5, 2, 4, 5, 1],
      [5, 2, 5, 5, 1],
      [2, 2, 1, 5, 1],
      [3, 1, 3, 5, 1],
      [2, 2, 2, 5, 1],
    ],
  );
});

test('value functions support zero offsets, fallback values, null-skipping, and frame boundaries', async () => {
  const source = fromColumns({ x: [null, 3, null, 5, 7, null] });
  const rows = await source
    .window(
      { frame: { type: 'rows', start: -1, end: 1 } },
      {
        first: win.firstValue('x').ignoreNulls(),
        last: win.lastValue('x').ignoreNulls(),
        second: win.nthValue('x', 2).ignoreNulls(),
        physical: win.nthValue('x', 2),
        here: win.lag('x', 0, 99).ignoreNulls(),
        prev: win.lag('x', 1, 99).ignoreNulls(),
        next: win.lead('x', 2, 99).ignoreNulls(),
        regular: win.lag('x', 1, 99),
        tile: win.ntile(4),
        large: win.ntile(100),
      },
    )
    .toRows();
  assert.deepEqual(
    rows.map((r) => [
      r.first,
      r.last,
      r.second,
      r.physical,
      r.here,
      r.prev,
      r.next,
      r.regular,
      r.tile,
      r.large,
    ]),
    [
      [3, 3, null, 3, null, 99, 5, 99, 1, 1],
      [3, 3, null, 3, 3, 99, 7, null, 1, 2],
      [3, 5, 5, null, null, 3, 7, 3, 2, 3],
      [5, 7, 7, 5, 5, 3, 99, null, 2, 4],
      [5, 7, 7, 7, 7, 5, 99, 5, 3, 5],
      [7, 7, null, null, null, 7, 99, 7, 4, 6],
    ],
  );
});

test('sliding aggregates match a direct frame scan over gaps, ties, filters and empty frames', async () => {
  const rows = Array.from({ length: 93 }, (_, i) => ({
    id: i,
    x: i % 9 === 0 ? null : ((i * 73) % 19) - 9,
    active: i % 4 !== 0,
    big: (1n << 65n) + BigInt(i % 5),
  }));
  const frames = [
    [-13, 7],
    [-5, -3],
    [1, 5],
    [2, 1],
    [-2, -3],
    [0, 0],
    [-2, 'unbounded'],
    ['unbounded', -4],
  ];
  for (const [start, end] of frames) {
    const output = await fromRows(rows)
      .window({ frame: { type: 'rows', start, end } }, (c) => ({
        n: agg.count(),
        total: agg.sum(c.x),
        distinct: agg.countDistinct(c.x),
        keep: agg.sum(c.x).filter(c.active),
        avg: agg.avg(c.x),
        min: agg.min(c.x),
        max: agg.max(c.x),
        best: agg.maxBy(c.id, c.x),
        sample: agg.arbitrary(c.x),
        flags: agg.boolOr(c.active),
        all: agg.boolAnd(c.active),
        history: agg.arrayAgg(c.x),
        pop: agg.variancePop(c.big),
        huge: agg.sum(c.big),
        first: win.firstValue(c.id),
        last: win.lastValue(c.id),
      }))
      .toRows({ batchSize: 7 });
    for (const [i, r] of output.entries()) {
      const frame = rows.slice(
        start === 'unbounded' ? 0 : Math.max(0, i + start),
        end === 'unbounded' ? rows.length : Math.max(0, i + end + 1),
      );
      const xs = frame.map((row) => row.x).filter((x) => x !== null);
      const total = xs.reduce((a, b) => a + b, 0);
      const keep = frame.filter((row) => row.active && row.x !== null).map((row) => row.x);
      const flags = frame.map((row) => row.active);
      assert.deepEqual(
        [
          r.n,
          r.total,
          r.distinct,
          r.keep,
          r.avg,
          r.min,
          r.max,
          r.best,
          r.sample,
          r.flags,
          r.all,
          r.history,
          r.huge,
          r.first,
          r.last,
        ],
        [
          frame.length,
          xs.length ? total : null,
          new Set(xs).size,
          keep.length ? keep.reduce((a, b) => a + b, 0) : null,
          xs.length ? total / xs.length : null,
          xs.length ? Math.min(...xs) : null,
          xs.length ? Math.max(...xs) : null,
          frame.find((row) => row.x === Math.max(...xs))?.id ?? null,
          xs[0] ?? null,
          frame.length ? flags.some(Boolean) : null,
          frame.length ? flags.every(Boolean) : null,
          frame.length ? frame.map((row) => row.x) : null,
          frame.length ? frame.reduce((sum, row) => sum + row.big, 0n) : null,
          frame[0]?.id ?? null,
          frame.at(-1)?.id ?? null,
        ],
        'frame ' + start + ' to ' + end + ' at ' + i,
      );
      if (frame.length) {
        const mean = frame.reduce((sum, row) => sum + (row.id % 5), 0) / frame.length;
        const variance = frame.reduce((sum, row) => sum + ((row.id % 5) - mean) ** 2, 0) / frame.length;
        assert.ok(Math.abs(r.pop - variance) < 1e-10);
      } else assert.equal(r.pop, null);
    }
  }
});

test('plans validate fields, offsets, frame bounds, argument types and operator limits', async () => {
  const source = fromColumns({ x: [1, 2, 3] });
  for (const build of [
    () => source.aggregate([], { b: agg.sum('missing') }),
    () => source.aggregate([], { b: agg.sum('x').filter('missing') }),
    () => source.window({ partitionBy: ['missing'] }, { b: win.rank() }),
    () => source.window({ orderBy: ['missing'] }, { b: win.rank() }),
    () => source.window({}, { b: win.lag('missing') }),
    () => source.window({}, { b: agg.sum('missing') }),
  ])
    assert.throws(build, { code: 'SCHEMA' });
  for (const build of [
    () => new Aggregate('unknown', [col('x')]),
    () => new Aggregate('sum', []),
    () => new Aggregate('maxBy', [col('x')]),
    () => new WindowFunction('rank', col('x')),
    () => new WindowFunction('lag'),
    () => new WindowFunction('unknown'),
    () => agg.count().distinct(),
    () => agg.sum('x').filter('x').filter('x'),
    () => win.rank().ignoreNulls(),
    () => win.ntile(0),
    () => win.nthValue('x', 0),
    () => win.lag('x', -1),
    () => win.lead('x', 1.5),
    () => source.window({ frame: { type: 'range', start: -1 } }, { b: agg.count() }),
    () => source.window({ frame: { type: 'rows', start: 0, end: -1 } }, { b: agg.count() }),
  ])
    assert.throws(build, { code: 'INVALID_ARGUMENT' });
  for (const measure of [agg.countIf('x'), agg.sum(lit('a')), agg.boolAnd('x'), agg.count().filter('x')])
    await assert.rejects(source.aggregate([], { b: measure }).toRows(), { code: 'TYPE' });
  await assert.rejects(
    fromColumns({ x: [1, 2n] })
      .aggregate([], { b: agg.sum('x') })
      .toRows(),
    { code: 'TYPE' },
  );
  for (const query of [
    source.window({}, { b: win.rowNumber() }),
    source.aggregate(['x'], {}),
    source.aggregate([], { b: agg.arrayAgg('x') }),
    source.aggregate([], { b: agg.countDistinct('x') }),
  ])
    await assert.rejects(query.toRows({ maxBufferedRows: 2 }), { code: 'RESOURCE_LIMIT' });
});

test('offset, position, and fallback expressions use the requesting row after a partition sort', async () => {
  const source = fromColumns({
    g: ['a', 'b', 'a', 'a', 'a', 'b'],
    time: [30, 10, 10, 20, 40, 20],
    x: [300, null, 100, null, 400, 200],
    offset: [2n, 0n, 1n, 1n, null, 4n],
    nth: [2, 1, 1, 3, null, 2],
    def: [-1, -2, -3, -4, -5, -6],
  });
  const seen = [];
  const fallback = scalar('fallback', (n) => {
    seen.push(n);
    return n;
  });
  const output = await source
    .window(
      {
        partitionBy: ['g'],
        orderBy: ['time'],
        frame: { type: 'rows', start: 'unbounded', end: 'unbounded' },
      },
      (c) => ({
        before: win.lag(c.x, c.offset, c.def),
        after: win.lead(c.x, c.offset, fallback(c.def)),
        skip: win.lag(c.x, c.offset, c.def).ignoreNulls(),
        nthRow: win.nthValue(c.x, c.nth.add(0)),
        nthNonNull: win.nthValue(c.x, c.nth).ignoreNulls(),
        outside: win.lag(c.x, 1n << 62n, c.def),
        absent: win.lead(c.x, null, c.def),
      }),
    )
    .toRows({ batchSize: 1 });
  assert.deepEqual(seen, [-1, -6]);
  assert.deepEqual(
    output.map((r) => [r.before, r.after, r.skip, r.nthRow, r.nthNonNull, r.outside, r.absent]),
    [
      [100, -1, -1, null, 300, -1, null],
      [null, null, null, null, 200, -2, null],
      [-3, null, -3, 100, 100, -3, null],
      [100, 300, 100, 300, 400, -4, null],
      [null, null, null, null, null, -5, null],
      [-6, -6, -6, 200, null, -6, null],
    ],
  );
});

test('invalid dynamic offsets and missing fallback columns fail consistently', async () => {
  const source = fromColumns({ x: [1, 2, 3] });
  for (const fn of [
    win.lag('x', col('missing')),
    win.lead('x', 1, col('missing')),
    win.nthValue('x', col('missing')),
  ])
    assert.throws(() => source.window({}, { y: fn }), { code: 'SCHEMA' });
  for (const fn of [
    win.lag('x', col('x').sub(2)),
    win.lead('x', lit(-1n)),
    win.nthValue('x', lit(0)),
    win.lead('x', lit(1.25)),
    win.lag('x', lit('1')),
    win.nthValue('x', lit(NaN)),
  ])
    await assert.rejects(source.window({}, { y: fn }).toRows(), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => win.ntile(), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => win.nthValue('x'), { code: 'INVALID_ARGUMENT' });
});
