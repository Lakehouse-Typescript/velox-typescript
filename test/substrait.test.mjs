import assert from 'node:assert/strict';
import test from 'node:test';
import { field, schema, tableFromArrays, tableFromIPC, tableToIPC } from 'arrow-typescript';
import { fromColumns, RowVector, scan } from 'velox-typescript';
import { fromArrow, fromIPC, toArrow, toIPC } from 'velox-typescript/arrow';
import { fromSubstrait } from 'velox-typescript/substrait';

const column = (name, type, nullable = true) => ({ name, type, nullable });
const ref = (index, type) => ({ kind: 'field', index, type });
const literal = (type, value) => ({ kind: 'literal', type, value });
const call = (name, ...args) => ({ kind: 'call', name, type: 'bool', args });
const output = (name, expression) => ({ name, expression });
const key = (expression, direction) => ({ expression, direction });
const id = ref(0, 'i64');
const base = 9007199254740992n;
const query = {
  table: ['sales', 'Orders'],
  fields: [column('id', 'i64', false)],
  filters: [],
  projection: [output('order', id)],
  orderBy: [],
};

test('bind a named table by exact name and rank filtered Arrow rows before projecting aliases', async () => {
  const source = tableFromArrays(
    {
      priority: [100, 8, null, 8, 6, 9, 8],
      active: [true, true, true, true, null, false, true],
      id: Array.from({ length: 7 }, (_, i) => base + BigInt(i)),
    },
    schema([field('priority', 'int8'), field('active', 'bool'), field('id', 'int64', false)]),
  );
  const compiled = {
    ...query,
    fields: [...query.fields, column('active', 'bool'), column('priority', 'i8')],
    filters: [call('gt', id, literal('i64', base)), ref(1, 'bool')],
    projection: [...query.projection, output('late', call('gte', id, literal('i64', base + 5n)))],
    orderBy: [key(ref(2, 'i8'), 'descending-null-last'), key(id, 'ascending-null-first')],
    fetch: { count: 2, offset: 1 },
  };
  const expected = [
    { order: base + 3n, late: false },
    { order: base + 6n, late: true },
  ];
  for (const input of [fromArrow(source), fromIPC(tableToIPC(source, 'file'))]) {
    const plan = fromSubstrait(compiled, (path, fields) => {
      assert.deepEqual(path, ['sales', 'Orders']);
      assert.deepEqual(fields, compiled.fields);
      return input;
    });
    const { rows, stats } = await plan.analyze({ batchSize: 2, maxBufferedRows: 3 });
    assert.deepEqual(rows, expected);
    assert.deepEqual(
      stats.map((op) => op.operator),
      ['Project', 'Limit', 'TopN', 'Filter', 'Filter', 'TableScan'],
    );
    assert.equal(stats[2].peakBufferedRows, 3);
    await assert.rejects(plan.toRows({ maxBufferedRows: 2 }), { code: 'RESOURCE_LIMIT' });
    assert.deepEqual((await toArrow(plan)).toArray(), expected);
  }
});

test('full sort and bounded TopN agree on Unicode scalar order, ties and null placement', async () => {
  const input = fromColumns({ ix: [0, 1, 2, 3, 4], word: ['𐀀', '\ue000', null, 'a', 'a'] });
  for (const [direction, expected] of [
    ['ascending-null-first', [2, 3, 4, 1, 0]],
    ['ascending-null-last', [3, 4, 1, 0, 2]],
    ['descending-null-first', [2, 0, 1, 3, 4]],
    ['descending-null-last', [0, 1, 3, 4, 2]],
  ]) {
    const ordered = {
      ...query,
      fields: [column('word', 'string'), column('ix', 'i32', false)],
      orderBy: [key(ref(0, 'string'), direction)],
      projection: [output('ix', ref(1, 'i32'))],
    };
    const full = fromSubstrait(ordered, () => input);
    const prefix = fromSubstrait({ ...ordered, fetch: { count: 3, offset: 0 } }, () => input);
    assert.deepEqual(
      (await full.toRows({ batchSize: 1 })).map((row) => row.ix),
      expected,
    );
    assert.deepEqual(
      (await prefix.toRows({ batchSize: 1 })).map((row) => row.ix),
      expected.slice(0, 3),
    );
  }
});

test('boolean calls retain three-valued logic, including empty and singleton AND and OR', async () => {
  const flag = ref(0, 'bool');
  const unknown = literal('bool', null);
  const predicates = {
    yes: call('and'),
    no: call('or'),
    one: call('and', flag),
    inverse: call('not', flag),
    both: call('and', literal('bool', true), unknown, flag),
    either: call('or', literal('bool', false), unknown, flag),
    absent: call('is_null', flag),
    present: call('is_not_null', flag),
    same: call('equal', flag, flag),
    different: call('not_equal', flag, unknown),
  };
  const plan = fromSubstrait(
    {
      ...query,
      fields: [column('flag', 'bool')],
      projection: Object.entries(predicates).map(([name, expr]) => output(name, expr)),
    },
    () => fromColumns({ flag: [true, false, null] }),
  );
  assert.deepEqual((await plan.toRows()).map(Object.values), [
    [true, false, true, false, null, true, false, true, true, null],
    [true, false, false, true, false, null, false, true, true, null],
    [true, false, null, null, null, null, true, false, null, null],
  ]);
});

test('unordered fetch closes a scan early, zero fetch leaves it unopened and unsafe sums use full sorting', async () => {
  let opened = 0,
    closed = 0;
  const input = scan(['id'], function* () {
    opened++;
    try {
      yield new RowVector({ id: [1n, 2n] });
      yield new RowVector({ id: [3n, 4n] });
    } finally {
      closed++;
    }
  });
  const build = (count, offset, orderBy = []) =>
    fromSubstrait({ ...query, fetch: { count, offset }, orderBy }, () => input);
  const order = [key(id, 'ascending-null-last')];
  assert.deepEqual(await build(0, 2, order).toRows(), []);
  assert.equal(opened, 0);
  assert.deepEqual(await build(1, 1).toRows(), [{ order: 2n }]);
  assert.deepEqual([opened, closed], [1, 1]);
  const large = build(Number.MAX_SAFE_INTEGER, 1, order);
  assert.match(large.explain(), /OrderBy/);
  assert.deepEqual(await large.toRows(), [{ order: 2n }, { order: 3n }, { order: 4n }]);
});

test('dynamic plans check signed integer ranges, nullability and exact bigint values on demand', async () => {
  for (const [type, allowed, rejected] of [
    ['i8', -128, -129],
    ['i16', 32767, 32768],
    ['i32', 2147483647, 2147483648],
    ['i64', -(1n << 63n), 1n << 63n],
    ['i64', 1n, 1],
    ['bool', false, 0],
    ['string', 'ok', null],
  ]) {
    const table = () => fromColumns({ v: [allowed, rejected] });
    const data = { ...query, fields: [column('v', type, false)], projection: [output('x', ref(0, type))] };
    await assert.rejects(fromSubstrait(data, table).toRows(), { code: 'TYPE' });
    assert.deepEqual(await fromSubstrait({ ...data, fetch: { count: 1 } }, table).toRows(), [{ x: allowed }]);
  }
  const empty = fromSubstrait({ ...query, projection: [] }, () => fromColumns({ id: [1n, 2n] }));
  assert.deepEqual(await empty.toRows(), [{}, {}]);
});

test('rejects missing fields, unsupported types, functions, invalid expressions and ordering at plan creation', () => {
  const table = () => fromColumns({ id: [1n] });
  const invalid = (extra, code) =>
    assert.throws(() => fromSubstrait({ ...query, ...extra }, table), { code });
  invalid({ table: [] }, 'INVALID_ARGUMENT');
  invalid({ fields: [column('ID', 'i64')] }, 'SCHEMA');
  invalid({ fields: [column('id', 'fp64')] }, 'TYPE');
  invalid({ fields: [...query.fields, ...query.fields] }, 'SCHEMA');
  invalid({ projection: [...query.projection, ...query.projection] }, 'SCHEMA');
  invalid({ filters: [id] }, 'TYPE');
  invalid({ orderBy: [key(id, 'unknown')] }, 'INVALID_ARGUMENT');
  for (const offset of [-1, 0.5, 2 ** 53]) invalid({ fetch: { offset, count: 1 } }, 'INVALID_ARGUMENT');
  const cycle = call('not');
  cycle.args.push(cycle);
  for (const [expr, code] of [
    [literal('i64', 1), 'TYPE'],
    [ref(1, 'i64'), 'SCHEMA'],
    [ref(0, 'i32'), 'TYPE'],
    [call('equal', id, literal('i32', 1)), 'TYPE'],
    [call('and', id), 'TYPE'],
    [call('not'), 'INVALID_ARGUMENT'],
    [call('plus', id, id), 'EXPRESSION'],
    [{ kind: 'subquery', type: 'bool' }, 'EXPRESSION'],
    [cycle, 'EXPRESSION'],
  ])
    invalid({ projection: [output('x', expr)] }, code);
  assert.throws(() => fromSubstrait(query, () => null), { code: 'SCHEMA' });
  const wrong = tableFromArrays({ id: [1] }, schema([field('id', 'int32')]));
  assert.throws(() => fromSubstrait(query, () => fromArrow(wrong)), { code: 'TYPE' });
});

test('Arrow and IPC retain declared widths, aliases and expression nullability in empty and all-null results', async () => {
  const source = fromArrow(
    tableFromArrays(
      {
        id: [base + 1n],
        code: [null],
        label: [null],
      },
      schema([
        field('id', 'int64', false, { key: 'order' }),
        field('code', 'int8'),
        field('label', 'largeUtf8'),
      ]),
    ),
  );
  const code = ref(1, 'i8');
  const compiled = {
    ...query,
    fields: [...query.fields, column('code', 'i8'), column('label', 'string')],
    projection: [
      output('number', id),
      output('tiny', code),
      output('name', ref(2, 'string')),
      output('noValue', literal('i16', null)),
      output('one', literal('i32', 1)),
      output('unknown', call('lt', code, literal('i8', 1))),
      output('absent', call('is_null', code)),
      output('certain', call('lte', id, id)),
    ],
  };
  const expected = schema([
    field('number', 'int64', false, { key: 'order' }),
    field('tiny', 'int8'),
    field('name', 'largeUtf8'),
    field('noValue', 'int16'),
    field('one', 'int32', false),
    field('unknown', 'bool'),
    field('absent', 'bool', false),
    field('certain', 'bool', false),
  ]);
  for (const count of [0, 1]) {
    const plan = fromSubstrait({ ...compiled, fetch: { count, offset: 0 } }, () => source);
    const result = await toArrow(plan);
    assert.deepEqual(result.schema, expected);
    assert.equal(result.numRows, count);
    for (const format of ['file', 'stream']) {
      const table = tableFromIPC(await toIPC(plan, undefined, { format }));
      assert.deepEqual(table.schema, expected);
      assert.deepEqual(table.toArray(), result.toArray());
    }
  }
});

test('an Arrow null vector adopts the declared type, while required values are checked when read', async () => {
  const source = fromArrow(tableFromArrays({ id: [null] }, schema([field('id', 'null')])));
  const plan = fromSubstrait({ ...query, fields: [column('id', 'i64')] }, () => source);
  assert.deepEqual((await toArrow(plan)).schema, schema([field('order', 'int64')]));
  const withNull = fromArrow(tableFromArrays({ id: [null] }, schema([field('id', 'int64')])));
  await assert.rejects(fromSubstrait(query, () => withNull).toRows(), { code: 'TYPE' });
});
