import assert from 'node:assert/strict';
import test from 'node:test';
import { field, schema, tableFromArrays, tableFromIPC, tableToIPC } from 'arrow-typescript';
import { fromColumns, scan } from 'velox-typescript';
import { fromIPC, toArrow, toIPC } from 'velox-typescript/arrow';
import { fromSubstrait } from 'velox-typescript/substrait';

const column = (name, type, nullable = false) => ({ name, type, nullable });
const read = (name, fields) => ({ kind: 'scan', table: ['ledger', name], fields });
const ref = (index, type) => ({ kind: 'field', index, type });
const select = (input, fields, projection, options = {}) => ({
  kind: 'select',
  input,
  fields,
  projection,
  filters: [],
  orderBy: [],
  ...options,
});
const sales = read('sales', [
  column('city', 'string'),
  column('trip_id', 'i64', true),
  column('amount', 'i64', true),
]);
const credits = read('credits', [
  column('trip_id', 'i64', true),
  column('city', 'string'),
  column('amount', 'i16', true),
]);
const left = select(
  sales,
  [sales.fields[1], sales.fields[0], sales.fields[2]],
  [ref(1, 'i64'), ref(0, 'string'), ref(2, 'i64')],
);
const link = {
  kind: 'join',
  joinType: 'left',
  left,
  right: credits,
  keys: [
    { left: 0, right: 0 },
    { left: 1, right: 1 },
  ],
  fields: [...left.fields, ...credits.fields].map((f, i) => ({
    ...f,
    name: 'c' + i,
    nullable: f.nullable || i >= 3,
  })),
};
const grouped = {
  kind: 'aggregate',
  input: link,
  groupBy: [1],
  measures: [
    { name: 'count' },
    { name: 'count', index: 5 },
    { name: 'sum', index: 2 },
    { name: 'sum', index: 5 },
    { name: 'min', index: 5 },
    { name: 'max', index: 5 },
  ],
  fields: [
    column('city', 'string'),
    column('rides', 'i64'),
    column('claims', 'i64'),
    column('gross', 'i64', true),
    column('returns', 'i64', true),
    column('low', 'i16', true),
    column('high', 'i16', true),
  ],
};
const query = select(
  grouped,
  grouped.fields,
  grouped.fields.map((f, i) => ref(i, f.type)),
  {
    orderBy: [
      { expression: ref(3, 'i64'), direction: 'descending-null-last' },
      { expression: ref(0, 'string'), direction: 'ascending-null-first' },
    ],
  },
);
const wide = 9007199254740993n;
const ledger = {
  sales: {
    amount: [wide, 7n, 19n, 5n, null, null],
    city: ['A', 'A', 'B', 'A', 'C', 'B'],
    trip_id: [wide, wide - 1n, wide, null, 2n, 7n],
  },
  credits: {
    amount: [2, 3, null, 4, 37],
    city: ['A', 'A', 'A', 'B', 'A'],
    trip_id: [wide, wide, wide - 1n, wide, null],
  },
};
const expected = [
  { city: 'A', rides: 4n, claims: 2n, gross: 2n * wide + 12n, returns: 5n, low: 2, high: 3 },
  { city: 'B', rides: 2n, claims: 1n, gross: 19n, returns: 4n, low: 4, high: 4 },
  { city: 'C', rides: 1n, claims: 0n, gross: null, returns: null, low: null, high: null },
];
function arrow([namespace, name], fields) {
  assert.equal(namespace, 'ledger');
  const types = { string: 'utf8', i16: 'int16', i64: 'int64' };
  const ordered = Object.keys(ledger[name]).map((key) => fields.find((f) => f.name === key));
  const table = tableFromArrays(
    ledger[name],
    schema(ordered.map((f) => field(f.name, types[f.type], f.nullable, { origin: name + '.' + f.name }))),
  );
  return fromIPC(tableToIPC(table, name === 'sales' ? 'file' : 'stream'));
}
const memory = ([, name]) => fromColumns(ledger[name]);

test('two-key left joins keep duplicate matches, skip null keys and retain 64-bit totals', async () => {
  for (const source of [memory, arrow]) {
    const plan = fromSubstrait(query, source);
    assert.match(plan.explain(), /HashJoin left/);
    assert.match(plan.explain(), /Aggregation/);
    for (const batchSize of [1, 3, 1024]) assert.deepEqual(await plan.toRows({ batchSize }), expected);
    const result = tableFromIPC(await toIPC(plan, undefined, { batchSize: 2 }));
    assert.deepEqual(result.toArray(), expected);
    assert.deepEqual(
      result.schema.fields.map((f) => [f.type, f.nullable]),
      [
        ['utf8', false],
        ['int64', false],
        ['int64', false],
        ['int64', true],
        ['int64', true],
        ['int16', true],
        ['int16', true],
      ],
    );
    if (source === arrow) assert.equal(result.schema.fields[0].metadata.origin, 'sales.city');
    await assert.rejects(plan.toRows({ maxBufferedRows: 4 }), { code: 'RESOURCE_LIMIT' });
  }
});

test('inner join values follow input positions after aliasing and a bounded fetch', async () => {
  const join = {
    ...link,
    joinType: 'inner',
    fields: link.fields.map((f, i) => ({ ...f, nullable: i === 4 ? false : f.nullable })),
  };
  const output = select(
    join,
    [column('toString', 'i16', true), column('__proto__', 'string')],
    [ref(5, 'i16'), ref(4, 'string')],
    {
      orderBy: [{ expression: ref(5, 'i16'), direction: 'ascending-null-last' }],
      fetch: { offset: 1, count: 2 },
    },
  );
  const plan = fromSubstrait(output, arrow);
  assert.match(plan.explain(), /TopN/);
  const rows = [
    { toString: 3, ['__proto__']: 'A' },
    { toString: 4, ['__proto__']: 'B' },
  ];
  assert.deepEqual(await plan.toRows({ batchSize: 1 }), rows);
  assert.deepEqual((await toArrow(plan)).toArray(), rows);
});

test('global counts and nullable sums retain their result types with empty and all-null inputs', async () => {
  const s = read('sales', [column('price', 'i32', true)]);
  const all = {
    kind: 'aggregate',
    input: s,
    groupBy: [],
    measures: [
      { name: 'count' },
      { name: 'count', index: 0 },
      { name: 'sum', index: 0 },
      { name: 'min', index: 0 },
    ],
    fields: [
      column('rows', 'i64'),
      column('present', 'i64'),
      column('total', 'i64', true),
      column('min', 'i32', true),
    ],
  };
  for (const price of [[], [null, null], [2147483647, 2147483647, null]]) {
    const plan = fromSubstrait(all, () => fromColumns({ price }));
    const values = price.filter((v) => v !== null);
    const row = {
      rows: BigInt(price.length),
      present: BigInt(values.length),
      total: values.length ? 4294967294n : null,
      min: values[0] ?? null,
    };
    assert.deepEqual((await toArrow(plan)).toArray(), [row]);
  }
  const empty = fromSubstrait({ ...all, groupBy: [0], fields: [...s.fields, ...all.fields] }, () =>
    fromColumns({ price: [] }),
  );
  const result = await toArrow(empty);
  assert.equal(result.numRows, 0);
  assert.deepEqual(
    result.schema.fields.map((f) => f.type),
    ['int32', 'int64', 'int64', 'int64', 'int32'],
  );
});

test('SUM checks the final i64 value before Arrow conversion and preserves exact cancellation', async () => {
  const s = read('sales', [column('price', 'i64')]);
  const total = {
    kind: 'aggregate',
    input: s,
    groupBy: [],
    measures: [{ name: 'sum', index: 0 }],
    fields: [column('n', 'i64', true)],
  };
  const plan = (price) => fromSubstrait(total, () => fromColumns({ price }));
  const max = (1n << 63n) - 1n;
  assert.deepEqual(await plan([max, 1n, -1n]).toRows(), [{ n: max }]);
  for (const prices of [
    [max, 1n],
    [-(1n << 63n), -1n],
  ]) {
    await assert.rejects(plan(prices).toRows(), { code: 'TYPE' });
    await assert.rejects(toIPC(plan(prices)), { code: 'TYPE' });
  }
});

test('the resolver stays lazy for zero fetch and shared scans can be used in self joins', async () => {
  let binds = 0,
    opens = 0;
  const x = read('ids', [column('id', 'i64')]);
  const self = {
    kind: 'join',
    joinType: 'inner',
    left: x,
    right: x,
    keys: [{ left: 0, right: 0 }],
    fields: [column('a', 'i64'), column('b', 'i64')],
  };
  const limited = select(self, [self.fields[1]], [ref(1, 'i64')], { fetch: { count: 0 } });
  const unopened = fromSubstrait(limited, (_, fields) => {
    binds++;
    return scan(
      fields.map((f) => f.name),
      function* () {
        opens++;
      },
    );
  });
  assert.deepEqual(await unopened.toRows(), []);
  assert.deepEqual({ binds, opens }, { binds: 1, opens: 0 });
  const plan = fromSubstrait(self, () => fromColumns({ id: [wide, wide - 1n] }));
  const rows = [
    { a: wide, b: wide },
    { a: wide - 1n, b: wide - 1n },
  ];
  assert.deepEqual(await Promise.all([plan.toRows(), plan.toRows()]), [rows, rows]);
});

test('invalid relation keys, groups, measures and output contracts fail before execution', () => {
  const invalid = (query, code) => assert.throws(() => fromSubstrait(query, memory), { code });
  invalid({ ...link, joinType: 'right' }, 'INVALID_ARGUMENT');
  invalid({ ...link, keys: [] }, 'INVALID_ARGUMENT');
  invalid({ ...link, keys: [{ left: 0, right: 19 }] }, 'SCHEMA');
  invalid({ ...link, keys: [{ left: 0, right: 1 }] }, 'TYPE');
  const other = { ...credits, fields: credits.fields.map((f, i) => (i === 2 ? { ...f, type: 'i64' } : f)) };
  invalid(
    {
      ...link,
      right: other,
      keys: [
        { left: 0, right: 0 },
        { left: 0, right: 2 },
      ],
    },
    'SCHEMA',
  );
  invalid(
    {
      ...link,
      keys: [
        { left: 0, right: 0 },
        { left: 2, right: 0 },
      ],
    },
    'SCHEMA',
  );
  invalid({ ...link, fields: link.fields.map((f, i) => (i === 4 ? { ...f, nullable: false } : f)) }, 'TYPE');
  invalid({ ...link, fields: link.fields.slice(0, 4) }, 'SCHEMA');
  invalid({ ...grouped, groupBy: [-1] }, 'SCHEMA');
  invalid({ ...grouped, groupBy: [1, 1] }, 'SCHEMA');
  invalid({ ...grouped, measures: [{ name: 'avg', index: 2 }] }, 'INVALID_ARGUMENT');
  invalid({ ...grouped, measures: [{ name: 'sum' }] }, 'INVALID_ARGUMENT');
  invalid({ ...grouped, measures: [{ name: 'min', index: 1 }] }, 'TYPE');
  invalid({ ...grouped, measures: [{ name: 'max', index: 90 }] }, 'SCHEMA');
  invalid({ ...query, fields: [query.fields[0], query.fields[0]] }, 'SCHEMA');
  invalid({ ...query, kind: 'union' }, 'INVALID_ARGUMENT');
  const cyclic = { ...query };
  cyclic.input = cyclic;
  invalid(cyclic, 'EXPRESSION');
});

test('Arrow ordinals remain distinct when physical fields resemble internal join or measure names', async () => {
  const a = read('a', [column('m0', 'i8'), column('r.id', 'i64')]);
  const b = read('b', [column('id', 'i64'), column('amt', 'i32')]);
  const j = {
    kind: 'join',
    joinType: 'inner',
    left: a,
    right: b,
    keys: [{ left: 1, right: 0 }],
    fields: [...a.fields, ...b.fields],
  };
  const summary = {
    kind: 'aggregate',
    input: j,
    groupBy: [0],
    measures: [{ name: 'sum', index: 3 }],
    fields: [column('group', 'i8'), column('collected', 'i64', true)],
  };
  const tables = {
    a: tableFromArrays(
      { 'r.id': [wide, wide - 1n], m0: [3, 3] },
      schema([field('r.id', 'int64', false), field('m0', 'int8', false)]),
    ),
    b: tableFromArrays(
      { id: [wide, wide - 1n], amt: [7, 11] },
      schema([field('id', 'int64', false), field('amt', 'int32', false)]),
    ),
  };
  const source = ([, name]) => fromIPC(tableToIPC(tables[name], 'stream'));
  const result = fromSubstrait(summary, source);
  assert.deepEqual(await result.toRows(), [{ group: 3, collected: 18n }]);
  assert.equal(result.explain().match(/\] Project /g)?.length, 1);
  const both = select(a, [column('first', 'i64'), column('again', 'i64')], [ref(1, 'i64'), ref(1, 'i64')]);
  const duplicated = fromSubstrait({ ...j, left: both, fields: [...both.fields, ...b.fields] }, source);
  assert.deepEqual(await duplicated.toRows(), [
    { first: wide, again: wide, id: wide, amt: 7 },
    { first: wide - 1n, again: wide - 1n, id: wide - 1n, amt: 11 },
  ]);
});
