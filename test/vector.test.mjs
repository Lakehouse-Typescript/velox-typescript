import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ArrayVector,
  ConstantVector,
  DecodedVector,
  DictionaryVector,
  FlatVector,
  LazyVector,
  MapVector,
  RowIndices,
  RowVector,
  SelectivityVector,
  Vector,
} from '../dist/vector.js';

test('flat vectors snapshot sparse arrays, typed views, bigint and binary input', () => {
  const input = [false, , 0, '', undefined, null];
  const flat = new FlatVector(input);
  input[0] = true;
  assert.deepEqual([...flat], [false, null, 0, '', null, null]);
  for (const data of [
    new Float64Array([-0, NaN, Infinity, 0.5]),
    new BigInt64Array([2n ** 60n, -80n]),
    new BigUint64Array([2n ** 64n - 1n]),
    new Int16Array([2, -257, -1, 3]).subarray(1, 3),
    Buffer.from([1, 2, 3]).subarray(1),
  ]) {
    const expected = Array.from(data);
    const vector = new FlatVector(data);
    data[0] = typeof data[0] === 'bigint' ? 0n : 0;
    assert.deepEqual(vector.toArray(), expected);
  }
});

test('dictionary mapping preserves wrapper nulls, base nulls, row order and repeats', () => {
  const base = new FlatVector(['A', null, 'C']);
  const indices = [2, null, 1, 2, 0];
  const dictionary = new DictionaryVector(base, indices);
  indices[1] = 0;
  assert.deepEqual(dictionary.toArray(), ['C', null, null, 'C', 'A']);
  const wrapped = dictionary.slice(1).take([2, 3, null, 0, 1]).slice(0, 5);
  const decoded = new DecodedVector(wrapped);
  assert.equal(decoded.base, base);
  assert.deepEqual(
    Array.from({ length: 5 }, (_, i) => decoded.index(i)),
    [2, 0, null, null, 1],
  );
  assert.deepEqual(wrapped.toArray(), ['C', 'A', null, null, null]);
  for (let i = 0; i < wrapped.length; i++) {
    assert.equal(decoded.get(i), wrapped.get(i));
    assert.equal(decoded.isNullAt(i), wrapped.isNullAt(i));
  }
  assert.deepEqual(new FlatVector([]).take([null, null]).toArray(), [null, null]);
  const constant = new ConstantVector(12, 4).slice(1);
  assert.equal(constant.encoding, 'constant');
  assert.equal(new DecodedVector(constant).index(2), 0);
  assert.deepEqual(constant.take([null, 1]).toArray(), [null, 12]);
  assert.equal(new DecodedVector(base).index(1), 1);
});

test('slice, length and selection checks run before uint32 conversion', () => {
  const flat = new FlatVector([1, 2]);
  assert.equal(flat.slice(0), flat);
  assert.deepEqual(flat.slice(2).toArray(), []);
  for (const index of [-1, 2, 2 ** 32, 0.1, NaN, Infinity, undefined]) {
    assert.throws(() => flat.get(index), { code: 'BOUNDS' });
    assert.throws(() => flat.take([index]), { code: 'BOUNDS' });
  }
  for (const [start, end] of [
    [-1, 1],
    [1, 0],
    [NaN, 0],
    [0, 3],
    [0.5, 1],
    [0, 1.5],
  ]) {
    assert.throws(() => flat.slice(start, end), { code: 'BOUNDS' });
  }
  assert.throws(() => new ConstantVector(3, -1), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => new ConstantVector(3, 2 ** 32), { code: 'BOUNDS' });
  assert.throws(() => flat.take(new RowIndices(1, [0])), { code: 'BOUNDS' });
  assert.throws(() => flat.take(new SelectivityVector(3)), { code: 'BOUNDS' });
  assert.throws(() => new RowVector({}, 2).take([3]), { code: 'BOUNDS' });
});

test('selectivity bitmaps isolate tail bits and are snapshotted once per batch', () => {
  for (const length of [0, 1, 30, 31, 32, 33, 64, 65, 97]) {
    const mask = new SelectivityVector(length);
    assert.deepEqual(
      [...mask],
      Array.from({ length }, (_, i) => i),
    );
    for (let i = 0; i < length; i += 3) mask.setSelected(i, false).setSelected(i, false);
    assert.equal(mask.countSelected, length - Math.ceil(length / 3));
    assert.equal([...mask].length, mask.countSelected);
    assert.throws(() => mask.isSelected(length), { code: 'BOUNDS' });
  }
  const mask = new SelectivityVector(65, false);
  mask.setSelected(64, true).setSelected(0, true).setSelected(31, true).setSelected(32, true);
  const batch = new RowVector({
    a: Uint16Array.from({ length: 65 }, (_, i) => i),
    b: new ConstantVector('b', 65),
  }).take(mask);
  mask.setSelected(31, false);
  assert.deepEqual(batch.column('a').toArray(), [0, 31, 32, 64]);
  assert.equal(batch.column('a').indices, batch.column('b').indices);
  assert.deepEqual([...mask.toIndices()], [0, 32, 64]);
});

test('lazy loads are deferred through dictionaries, slicing and concatenation', () => {
  let loads = 0;
  const lazy = new LazyVector(3, () => {
    loads++;
    return new FlatVector([10, 20, 30]);
  });
  const batch = new RowVector({ a: lazy, b: [1, 2, 3] });
  const parts = [batch.slice(1), batch.slice(0, 0), batch.take([null, 0])];
  const joined = RowVector.concat(parts);
  assert.deepEqual(joined.column('b').toArray(), [2, 3, null, 1]);
  assert.equal(joined.get(2).a, null);
  assert.equal(lazy.loaded, false);
  assert.throws(() => lazy.get(3), { code: 'BOUNDS' });
  assert.equal(loads, 0);
  assert.deepEqual(joined.column('a').take([3, 0, 1, 2, 3, 0]).toArray(), [10, 20, 30, null, 10, 20]);
  assert.equal(lazy.loaded, true);
  assert.equal(loads, 1);
  assert.deepEqual(new LazyVector(2, () => new Int32Array([1, 2])).toArray(), [1, 2]);
  assert.equal(Vector.concat([lazy]), lazy);
  assert.deepEqual(Vector.concat([]).toArray(), []);
});

test('lazy load failures are retained and recursive loads fail cleanly', () => {
  let calls = 0;
  const original = new Error('unavailable');
  const failing = new LazyVector(1, () => {
    calls++;
    throw original;
  });
  for (let i = 0; i < 2; i++) assert.throws(() => failing.get(0), { code: 'EXECUTION', cause: original });
  assert.equal(calls, 1);
  assert.throws(() => new LazyVector(2, () => [1]).get(0), { code: 'SCHEMA' });
  assert.throws(() => new LazyVector(0, null), { code: 'INVALID_ARGUMENT' });
  const recursive = new LazyVector(1, () => recursive);
  assert.throws(() => recursive.get(0), /Recursive/);
});

test('batch schema inference, projection and concatenation retain empty and unusual names', () => {
  const row = Object.fromEntries([
    ['x', 0],
    ['__proto__', 1],
    ['constructor', 2],
    ['', true],
  ]);
  const rows = RowVector.fromRows([row, { toString: 'ok', x: undefined }]);
  assert.deepEqual(rows.names, ['x', '__proto__', 'constructor', '', 'toString']);
  assert.deepEqual(rows.get(0), { ...row, toString: null });
  assert.equal(rows.get(1).__proto__, null);
  assert.equal(rows.get(1).constructor, null);
  assert.equal(rows.get(1).x, null);
  assert.equal(Object.getPrototypeOf(rows.get(1)), Object.prototype);
  assert.deepEqual(RowVector.fromRows([row], ['', '9', '2', 'missing']).names, ['2', '9', '', 'missing']);
  assert.deepEqual(RowVector.fromRows([row], ['', 'missing']).get(0), { '': true, missing: null });
  assert.deepEqual(RowVector.fromRows([], ['id']).names, ['id']);
  assert.deepEqual(RowVector.concat([]).toRows(), []);
  assert.deepEqual(RowVector.fromRows([row, row], []).slice(1).toRows(), [{}]);
  assert.deepEqual(RowVector.concat([new RowVector({}, 2), new RowVector({}, 1)]).toRows(), [{}, {}, {}]);
  assert.throws(() => rows.column('hasOwnProperty'), { code: 'SCHEMA' });
  assert.throws(() => RowVector.fromRows([], ['a', 'a']), { code: 'SCHEMA' });
  assert.throws(() => RowVector.fromRows([null]), { code: 'TYPE' });
  assert.throws(() => new RowVector(new Map([[1, []]])), { code: 'SCHEMA' });
  assert.throws(() => new RowVector({ id: [1], value: [1, 2] }), { code: 'SCHEMA' });
  assert.throws(() => new RowVector({ id: [1] }, 2), { code: 'SCHEMA' });
  assert.throws(() => RowVector.concat([new RowVector({ a: [], b: [] }), new RowVector({ b: [], a: [] })]), {
    code: 'SCHEMA',
  });
});

test('nested vectors distinguish null, empty and populated collections', () => {
  const data = new ArrayVector(new Uint32Array([1, 3, 3, 4]), [99, null, 'b', 'hidden'], [true, true, false]);
  assert.deepEqual(data.toArray(), [[null, 'b'], [], null]);
  assert.equal(data.offsetAt(1), 3);
  assert.equal(data.sizeAt(2), 0);
  assert.deepEqual(data.take([2, 0, 1]).toArray(), [null, [null, 'b'], []]);
  const map = new MapVector([0, 2, 3, 3], ['a', 'b', null], [1, null, 3], new Uint8Array([1, 0, 1]));
  assert.deepEqual(map.toArray(), [
    new Map([
      ['a', 1],
      ['b', null],
    ]),
    null,
    new Map(),
  ]);
  assert.throws(() => new MapVector([0, 1], [null], [1]).get(0), /Null map key/);
  assert.throws(() => new MapVector([0, 2], [{ a: 1 }, { a: 1 }], [1, 2]).get(0), /Duplicate map key/);
  assert.throws(() => new MapVector([0, 1], ['a'], []), { code: 'SCHEMA' });
  assert.throws(() => new ArrayVector([0, 3], [1]), { code: 'BOUNDS' });
  assert.throws(() => new ArrayVector([1, 0], [1]), { code: 'BOUNDS' });
  assert.throws(() => new ArrayVector([0, 1], [1], [2]), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => new ArrayVector([0, 1], [1], []), { code: 'SCHEMA' });
});

test('seeded encoded vectors match independently gathered flat values', () => {
  let state = 8128;
  const random = (n) => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % n;
  for (let iteration = 0; iteration < 100; iteration++) {
    const source = Array.from({ length: 1 + random(31) }, () => (random(4) === 0 ? null : random(100)));
    let expected = source;
    let encoded = new LazyVector(source.length, () => source);
    for (let layer = 0; layer < 7; layer++) {
      const indices = Array.from({ length: 1 + random(31) }, () =>
        random(7) === 0 ? null : random(expected.length),
      );
      const start = random(indices.length);
      expected = indices.slice(start).map((index) => (index === null ? null : expected[index]));
      encoded = encoded.take(indices).slice(start);
    }
    const decoded = new DecodedVector(encoded);
    assert.deepEqual(
      Array.from({ length: decoded.length }, (_, i) => decoded.get(i)),
      expected,
    );
    assert.deepEqual(encoded.toArray(), expected);
  }
});

test('null checks through wrapped nested columns skip child loading', () => {
  const elements = new LazyVector(2, () => {
    throw new Error('unreachable');
  });
  const values = new ArrayVector([0, 0, 1, 2], elements, [1, 1, 0]);
  const selected = values.slice(1).take([0, 1, null]);
  const decoded = new DecodedVector(selected);
  assert.equal(selected.isNullAt(0), false);
  assert.equal(selected.isNullAt(1), true);
  assert.equal(decoded.isNullAt(0), false);
  assert.equal(decoded.isNullAt(1), true);
  assert.equal(decoded.isNullAt(2), true);
  assert.equal(elements.loaded, false);
  assert.throws(() => new SelectivityVector(1, 1), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => new SelectivityVector(1).setSelected(0, 1), { code: 'INVALID_ARGUMENT' });
});

test('physical base iteration crosses views and concatenations without loading', () => {
  const left = new FlatVector([1, 2]);
  const right = new LazyVector(2, () => [3, 4]);
  const result = Vector.concat([left, right]).slice(1).take([0, 2]);
  assert.deepEqual([...result.baseVectors()], [left, right]);
  assert.equal(right.loaded, false);
});
