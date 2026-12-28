import assert from 'node:assert/strict';
import test from 'node:test';
import { VeloxError } from '../dist/errors.js';
import { call, coalesce, col, evaluateAll, ifElse, lit, scalar, tryExpr } from '../dist/expression.js';
import {
  ConstantVector,
  DictionaryVector,
  FlatVector,
  LazyVector,
  RowIndices,
  RowVector,
} from '../dist/vector.js';

const single = new RowVector({}, 1);
const value = (expr) => expr.evaluate(single).get(0);
const outputs = (batch, ...exprs) => evaluateAll(batch, exprs).map((v) => v.toArray());

test('column references preserve encodings and literals preserve cardinality', () => {
  const x = new FlatVector([2, 4]).take([1, null, 0]);
  const batch = new RowVector({ x });
  assert.equal(col('x').evaluate(batch), x);
  assert.deepEqual(outputs(batch, col('x'), lit(0), lit(null)), [
    [4, null, 2],
    [0, 0, 0],
    [null, null, null],
  ]);
  assert.equal(lit('x').evaluate(batch).encoding, 'constant');
  assert.equal(lit(2).mul(3).evaluate(batch).encoding, 'constant');
  assert.deepEqual(evaluateAll(batch, []), []);
  assert.equal(col('a."').eq("O'Brien").toString(), `eq("a.""", 'O''Brien')`);
  assert.equal(lit(20n).toString(), '20n');
  assert.equal(col('x').asc().nulls, 'last');
  assert.equal(col('x').desc('first').nulls, 'first');
});

test('schema and function validation happen before data access, including empty batches', () => {
  const batch = new RowVector({ x: [] });
  const expr = ifElse(false, col('missing'), col('x'));
  assert.throws(() => expr.validate(batch.names), { code: 'SCHEMA' });
  assert.throws(() => tryExpr(expr).evaluate(batch), { code: 'SCHEMA' });
  assert.throws(() => col(42), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => call('__proto__', 1), { code: 'EXPRESSION' });
  assert.throws(() => call('constructor', 1), { code: 'EXPRESSION' });
  assert.throws(() => call('eq', 1), /expects 2/);
  assert.throws(() => coalesce(), /at least 1/);
  assert.throws(() => call('substr', 1), /2 to 3/);
  assert.throws(() => lit('1').tryCast('invalid'), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(lit(1n).div(0n).evaluate(batch).toArray(), []);
  assert.deepEqual(outputs(new RowVector({ ['__proto__']: [3] }), col('__proto__').add(4)), [[7]]);
});

test('SQL three-valued logic and row-wise branch selection', () => {
  const truth = [true, false, null];
  const batch = new RowVector({ x: truth.flatMap((x) => [x, x, x]), y: [...truth, ...truth, ...truth] });
  const x = col('x'),
    y = col('y');
  assert.deepEqual(outputs(batch, x.and(y), x.or(y), x.not(), ifElse(x, 'yes', 'no')), [
    [true, false, null, false, false, false, null, false, null],
    [true, true, true, true, false, null, true, null, null],
    [false, false, false, true, true, true, null, null, null],
    ['yes', 'yes', 'yes', 'no', 'no', 'no', 'no', 'no', 'no'],
  ]);
  const invalid = lit(1n).div(0n).gt(0n);
  assert.equal(value(invalid.and(false)), false);
  assert.equal(value(invalid.or(true)), true);
  assert.throws(() => value(invalid.or(null)), { code: 'ARITHMETIC' });
  assert.throws(() => value(lit('true').and(true)), { code: 'TYPE' });
  assert.equal(value(call('and', null, true, false)), false);
});

test('unselected branches keep lazy inputs unloaded, including strict scalar arguments', () => {
  const unused = new LazyVector(2, () => {
    throw Error('unused');
  });
  const batch = new RowVector({ unused, x: [1, 2] });
  const field = col('unused');
  assert.deepEqual(
    outputs(
      batch,
      ifElse(false, field, 4),
      coalesce(col('x'), field),
      lit(false).and(field),
      lit(true).or(field),
      lit(null).add(field),
    ),
    [
      [4, 4],
      [1, 2],
      [false, false],
      [true, true],
      [null, null],
    ],
  );
  assert.equal(unused.loaded, false);
  assert.throws(() => tryExpr(field).evaluate(batch), { code: 'EXECUTION' });
});

test('comparison, null predicates, IN, and structural equality follow key semantics', () => {
  const x = col('x');
  const batch = new RowVector({ x: [null, 1, 2, 3] });
  assert.deepEqual(
    outputs(
      batch,
      x.eq(null),
      x.distinctFrom(null),
      x.isNull(),
      x.isNotNull(),
      x.isIn([2, null]),
      x.isIn([1, 3]),
      x.between(1, 2),
      call('nullif', x, 2),
    ),
    [
      [null, null, null, null],
      [false, true, true, true],
      [true, false, false, false],
      [false, true, true, true],
      [null, null, true, null],
      [null, true, false, true],
      [null, true, true, false],
      [null, 1, null, 3],
    ],
  );
  assert.equal(value(lit(NaN).eq(NaN)), true);
  assert.equal(value(lit(-0).eq(0)), true);
  assert.equal(value(lit(1n).neq(1)), true);
  assert.equal(value(lit([1, null, 2]).eq([1, null, 2])), true);
  assert.equal(value(lit({ a: true, b: 2 }).eq({ b: 2, a: true })), true);
  assert.equal(value(lit(2).lt(3).and(lit(3).lte(3)).and(lit(2).gte(1)).and(lit(2).gt(1))), true);
  assert.throws(() => value(lit('a').lt(1)), { code: 'TYPE' });
  assert.equal(value(call('greatest', 2, 3, -5)), 3);
  assert.equal(value(call('least', 2, 3, -5)), -5);
  assert.equal(value(call('least', 2, null)), null);
});

test('numbers use IEEE division and bigints retain arbitrary integer precision', () => {
  assert.equal(value(lit(3).div(0)), Infinity);
  assert.equal(value(lit(0).div(0)), NaN);
  assert.equal(value(lit(-7n).div(2n)), -3n);
  assert.equal(
    value(
      lit(2n ** 63n)
        .add(1n)
        .mul(2n)
        .sub(2n),
    ),
    2n ** 64n,
  );
  assert.equal(value(lit(7n).negate().mod(4n).abs()), 3n);
  assert.equal(value(lit(10).mod(4).mul(2).sub(9).abs()), 5);
  assert.throws(() => value(lit(1n).add(1)), { code: 'TYPE' });
  assert.throws(() => value(lit('1').negate()), { code: 'TYPE' });
  assert.equal(value(call('sqrt', 4)), 2);
  assert.equal(value(call('ceil', -1.8)), -1);
  assert.equal(value(call('floor', -1.1)), -2);
  assert.equal(value(call('round', -1.5)), -2);
  for (const op of ['ceil', 'floor', 'round']) assert.equal(value(call(op, 9n)), 9n);
});

test('tryCast protects conversion, tryExpr protects nested arithmetic per row', () => {
  const source = col('a').div(col('b'));
  const batch = new RowVector({ a: [3n, 4n, 7n, null], b: [1n, 0n, 3n, 0n] });
  assert.deepEqual(tryExpr(source.cast('double')).evaluate(batch).toArray(), [3, null, 2, null]);
  assert.throws(() => source.tryCast('double').evaluate(batch), { code: 'ARITHMETIC', message: /row 1/ });
  assert.deepEqual(ifElse(col('b').eq(0n), null, source).evaluate(batch).toArray(), [3n, null, 2n, null]);
  assert.deepEqual(
    col('x')
      .tryCast('bigint')
      .evaluate(
        new RowVector({
          x: ['-9223372036854775808', '9223372036854775808', '0xf', ' +12 ', '-1.2', true, NaN, -1.5, null],
        }),
      )
      .toArray(),
    [-(2n ** 63n), null, null, 12n, null, 1n, 0n, -2n, null],
  );
  assert.throws(() => value(lit(2147483648).cast('integer')), { code: 'TYPE' });
  assert.equal(value(lit(2147483648).tryCast('integer')), null);
  assert.equal(value(lit('2147483647').cast('integer')), 2147483647);
  assert.equal(value(lit('1.23E-2').cast('double')), 0.0123);
  assert.equal(value(lit('').tryCast('double')), null);
  assert.equal(value(lit('t').cast('boolean')), true);
  assert.equal(value(lit(0n).cast('boolean')), false);
  assert.equal(value(lit(' false ').cast('boolean')), false);
  assert.equal(value(lit('no').tryCast('boolean')), null);
  assert.equal(value(lit(false).cast('varchar')), 'false');
});

test('string functions count Unicode code points and use one-based positions', () => {
  const s = 'A🙂東京';
  assert.equal(value(lit(s).length()), 4);
  assert.equal(value(lit(new Uint8Array([1, 2])).length()), 2);
  assert.equal(value(call('substr', s, 2, 2)), '🙂東');
  assert.equal(value(call('substr', s, -1)), '京');
  for (const pos of [0, 5, -5]) assert.equal(value(call('substr', s, pos)), '');
  assert.equal(
    value(call('concat', call('trim', '  hello '), lit('Zoë').upper(), lit('É').lower())),
    'helloZOËé',
  );
  assert.equal(value(call('replace', 'abcabc', 'ab', '$&')), '$&c$&c');
  assert.equal(value(call('starts_with', s, 'A')), true);
  assert.equal(value(call('ends_with', s, '京')), true);
  assert.deepEqual(value(call('split', s, '')), Array.from(s));
  assert.deepEqual(value(call('split', 'A,B,C', ',')), ['A', 'B', 'C']);
  assert.throws(() => value(call('substr', s, 0.1)), { code: 'TYPE' });
  assert.throws(() => value(lit(8).upper()), { code: 'TYPE' });
});

test('array and map functions handle nulls, negative indices and structural keys', () => {
  const map = new Map([
    [[1, 2], 'a'],
    ['b', 2],
  ]);
  assert.equal(value(call('element_at', map, [1, 2])), 'a');
  assert.equal(value(call('element_at', map, 'b')), 2);
  assert.equal(value(call('element_at', map, 'missing')), null);
  assert.equal(value(call('element_at', map, [2, 1])), null);
  assert.equal(value(call('cardinality', map)), 2);
  const xs = [3, null, 1];
  assert.equal(value(call('cardinality', xs)), 3);
  assert.equal(value(call('element_at', xs, -1)), 1);
  assert.equal(value(call('element_at', xs, 1)), 3);
  assert.equal(value(call('element_at', xs, 10)), null);
  assert.throws(() => value(call('element_at', xs, 0)), { code: 'EXPRESSION' });
  assert.equal(value(call('contains', xs, 1)), true);
  assert.equal(value(call('contains', xs, 5)), null);
  assert.equal(value(call('contains', [1, 2], 5)), false);
});

test('local UDFs share work across roots and respect row selection and null policy', () => {
  const batch = new RowVector({ x: [-1, 0, 1, 2, null] });
  const calls = [];
  const f = scalar('plusOne', (x) => {
    calls.push(x);
    return x + 1;
  });
  const e = f(col('x'));
  assert.deepEqual(outputs(batch, ifElse(col('x').gt(0), e, 0), e.mul(e), e), [
    [0, 0, 2, 3, 0],
    [0, 1, 4, 9, null],
    [0, 1, 2, 3, null],
  ]);
  assert.deepEqual(calls, [-1, 0, 1, 2]);
  const safe = scalar('default', (x) => x ?? -1, { nullHandling: 'call' });
  assert.equal(value(safe(null)), -1);
  const bad = scalar('fail', () => {
    throw Error('oops');
  });
  assert.equal(value(tryExpr(bad())), null);
  assert.throws(() => value(bad()), { code: 'EXPRESSION', message: /fail.*row 0/ });
  const cancel = scalar('cancel', () => {
    throw new VeloxError('CANCELLED', 'stopped');
  });
  assert.throws(() => value(tryExpr(cancel())), { code: 'CANCELLED' });
  assert.throws(() => value(scalar('async', async () => 1)()), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => scalar('bad', null), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => scalar('bad', () => 1, { nullHandling: 'bad' }), { code: 'INVALID_ARGUMENT' });
});

test('deterministic functions peel shared dictionary indices and leave unreferenced values untouched', () => {
  const indices = new RowIndices(3, [1, 1, null, 0, 1, 0, null, 1]);
  const batch = new RowVector({
    x: new DictionaryVector(new FlatVector([2, 3, 'bad']), indices),
    y: new DictionaryVector(new FlatVector([10, 20, 30]), indices),
    z: new FlatVector([1, 2]).take([0, 1, 1, 1, 0, 0, 1, 1]),
    c: new ConstantVector(7, 8),
  });
  const calls = [];
  const f = scalar(
    'twice',
    (x) => {
      calls.push(x);
      return 2 * x;
    },
    { deterministic: true },
  );
  const [sum, filled, unaligned, constant] = evaluateAll(batch, [
    f(col('x').add(col('y'))),
    coalesce(col('x'), 7),
    col('x').add(col('z')),
    col('c').add(1),
  ]);
  assert.deepEqual(calls, [23, 12]);
  assert.deepEqual(sum.toArray(), [46, 46, null, 24, 46, 24, null, 46]);
  assert.equal(sum.encoding, 'dictionary');
  assert.equal(sum.indices, indices);
  assert.deepEqual(filled.toArray(), [3, 3, 7, 2, 3, 2, 7, 3]);
  assert.equal(filled.encoding, 'dictionary');
  assert.deepEqual(unaligned.toArray(), [4, 5, null, 4, 4, 3, null, 5]);
  assert.equal(unaligned.encoding, 'flat');
  assert.equal(constant.encoding, 'constant');
  assert.deepEqual(constant.toArray(), new Array(8).fill(8));
  let counter = 0;
  const volatile = scalar('next', () => ++counter);
  assert.deepEqual(volatile().evaluate(batch).toArray(), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('seeded equivalence across lazy, nested dictionary, sliced and flat encodings', () => {
  let seed = 547271;
  const random = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  const x = col('x'),
    y = col('y');
  const expressions = [
    x.mul(y).sub(1),
    x.lte(0).and(y.gt(0)),
    x.isNull().or(y.isNotNull()),
    coalesce(x, y, -1),
    ifElse(x.lt(0), null, y),
    tryExpr(lit(20n).div(x.cast('bigint'))),
    x.isIn([1, 2, null]),
  ];
  for (let i = 0; i < 100; i++) {
    const base = Array.from({ length: 1 + random(24) }, () => (random(5) ? random(13) - 6 : null));
    const vector = new LazyVector(base.length, () => base);
    const selected = (length) => Array.from({ length }, () => (random(4) ? random(base.length) : null));
    const source = vector.take(selected(20)).slice(1, 19);
    const n = random(100);
    const indices = new RowIndices(
      18,
      Array.from({ length: n }, () => (random(3) ? random(18) : null)),
    );
    const batch = new RowVector({ x: source.take(indices), y: source.take(indices) });
    const flat = RowVector.fromRows(batch.toRows(), ['x', 'y']);
    assert.deepEqual(outputs(batch, ...expressions), outputs(flat, ...expressions), 'trial ' + i);
  }
});

test('shared expressions keep explanations compact and report one outcome per row', () => {
  let expr = col('x').add(0);
  for (let level = 0; level < 30; level++) expr = expr.add(expr);
  const description = expr.toString();
  assert.ok(description.length < 1024);
  assert.match(description, /#1=/);
  assert.equal(expr.evaluate(new RowVector({ x: [1] })).get(0), 2 ** 30);
  let attempts = 0;
  const flaky = scalar('flaky', () => {
    if (++attempts === 1) throw Error('first call');
    return attempts;
  })();
  assert.deepEqual(outputs(new RowVector({}, 2), tryExpr(flaky), tryExpr(flaky)), [
    [null, 2],
    [null, 2],
  ]);
  assert.equal(attempts, 2);
  assert.throws(() => evaluateAll(single, [123]), { code: 'INVALID_ARGUMENT' });
});

test('casts, nested literal labels, and Unicode replacements preserve scalar boundaries', () => {
  const epoch = new Date(0);
  assert.equal(value(lit(epoch).cast('varchar')), epoch.toISOString());
  assert.equal(value(lit('NaN').cast('double')), NaN);
  assert.equal(value(lit('-inf').cast('double')), -Infinity);
  assert.equal(value(lit('+Infinity').cast('double')), Infinity);
  assert.equal(value(lit(true).cast('boolean')), true);
  assert.equal(value(lit({}).tryCast('varchar')), null);
  assert.equal(value(call('replace', '🙂', '', ':')), ':🙂:');
  assert.equal(lit(epoch).toString(), epoch.toISOString());
  assert.equal(lit(new Date(NaN)).toString(), 'Invalid Date');
  assert.equal(lit(new Uint8Array([1])).toString(), 'bytes(1)');
  assert.equal(lit(new Map()).toString(), 'map(0)');
  assert.equal(lit([0, 1]).toString(), 'array(2)');
  assert.equal(lit({ a: 1 }).toString(), 'row(a)');
  assert.equal(lit(true).toString(), 'true');
  assert.equal(value(coalesce(null, null)), null);
  for (const [fn, args] of [
    ['element_at', [1, 1]],
    ['contains', ['x', 'x']],
    ['cardinality', [7]],
  ]) {
    assert.throws(() => value(call(fn, ...args)), { code: 'TYPE' });
  }
});

test('membership snapshots constants and evaluates expression candidates lazily', () => {
  const candidates = [NaN, -0, 1n, 'x'];
  const check = col('x').isIn(candidates);
  candidates.length = 0;
  const batch = new RowVector({ x: [NaN, 0, 1n, 'x', 1, null] });
  assert.deepEqual(check.evaluate(batch).toArray(), [true, true, true, true, false, null]);
  assert.throws(() => col('x').isIn([]), { code: 'INVALID_ARGUMENT' });
  assert.equal(value(lit([1, 2]).isIn([[1, 2], [3]])), true);
  assert.equal(value(lit(4).isIn([null, lit(4), lit(1n).div(0n)])), true);
  assert.equal(value(lit(null).isIn([lit('x')])), null);
  assert.equal(value(lit(2).isIn([lit(1), null])), null);
  assert.equal(value(lit(2).isIn([lit(3)])), false);
});

test('a rejected async scalar is reported synchronously without leaking an unhandled rejection', async () => {
  const invalid = scalar('asyncFailure', async () => {
    throw new Error('rejected result');
  });
  assert.throws(() => value(invalid()), { code: 'INVALID_ARGUMENT' });
  await new Promise((resolve) => setImmediate(resolve));
});
