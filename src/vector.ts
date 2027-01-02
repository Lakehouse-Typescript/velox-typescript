import { VeloxError, checkInteger } from './errors.js';
import { keyOf } from './keys.js';

export type Row = Record<string, unknown>;
export type VectorInput<T = unknown> = Vector<T> | ArrayLike<T | null | undefined>;
export type VectorEncoding =
  'flat' | 'constant' | 'dictionary' | 'lazy' | 'slice' | 'concat' | 'array' | 'map' | 'custom';

// The last uint32 value is reserved for a null mapping.
const NULL_INDEX = 0xffffffff;

function checkLength(length: number): void {
  checkInteger(length, 'Vector length');
  if (length > NULL_INDEX) throw new VeloxError('BOUNDS', 'Vector exceeds the uint32 row limit');
}

function checkIndex(index: number, length: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= length)
    throw new VeloxError('BOUNDS', `Row index ${index} outside [0, ${length})`);
}

function checkSlice(start: number, end: number, length: number): void {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || end > length)
    throw new VeloxError('BOUNDS', `Invalid slice [${start}, ${end}) for ${length} rows`);
}

/** A reusable gather operation. Null entries add nulls independently of the input. */
export class RowIndices {
  readonly sourceLength: number;
  readonly #indices: Uint32Array;

  constructor(sourceLength: number, indices: ArrayLike<number | null>) {
    checkLength(sourceLength);
    checkLength(indices.length);
    this.sourceLength = sourceLength;
    this.#indices = new Uint32Array(indices.length);
    for (let i = 0; i < indices.length; i++) {
      const index = indices[i];
      if (index !== null) checkIndex(index, sourceLength);
      this.#indices[i] = index ?? NULL_INDEX;
    }
  }

  get length(): number {
    return this.#indices.length;
  }

  get(i: number): number | null {
    checkIndex(i, this.length);
    const index = this.#indices[i];
    return index === NULL_INDEX ? null : index;
  }

  static forLength(length: number, indices: RowSelection): RowIndices {
    if (indices instanceof RowIndices || indices instanceof SelectivityVector) {
      const source = indices instanceof RowIndices ? indices.sourceLength : indices.length;
      if (length !== source)
        throw new VeloxError('BOUNDS', `Selection expects ${source} rows, got ${length}`);
      return indices instanceof RowIndices ? indices : new RowIndices(length, indices.toIndices());
    }
    return new RowIndices(length, indices);
  }
}

export type RowSelection = ArrayLike<number | null> | RowIndices | SelectivityVector;

/** A mutable bitmap for a subset of row positions. Gathering snapshots the current selection. */
export class SelectivityVector implements Iterable<number> {
  readonly length: number;
  readonly #words: Uint32Array;
  #count: number;

  constructor(length: number, selected = true) {
    checkLength(length);
    if (typeof selected !== 'boolean')
      throw new VeloxError('INVALID_ARGUMENT', 'Expected a boolean selection flag');
    this.length = length;
    this.#words = new Uint32Array(Math.ceil(length / 32));
    this.#count = selected ? length : 0;
    if (selected) {
      this.#words.fill(0xffffffff);
      if (length % 32) this.#words[this.#words.length - 1] = 0xffffffff >>> (32 - (length % 32));
    }
  }

  get countSelected(): number {
    return this.#count;
  }

  isSelected(i: number): boolean {
    checkIndex(i, this.length);
    return (this.#words[i >>> 5] & (1 << (i & 31))) !== 0;
  }

  setSelected(i: number, selected: boolean): this {
    if (typeof selected !== 'boolean')
      throw new VeloxError('INVALID_ARGUMENT', 'Expected a boolean selection flag');
    if (this.isSelected(i) !== selected) {
      this.#words[i >>> 5] ^= 1 << (i & 31);
      this.#count += selected ? 1 : -1;
    }
    return this;
  }

  *[Symbol.iterator](): IterableIterator<number> {
    for (let w = 0; w < this.#words.length; w++) {
      let bits = this.#words[w];
      while (bits) {
        yield w * 32 + 31 - Math.clz32(bits & -bits);
        bits &= bits - 1;
      }
    }
  }

  toIndices(): Uint32Array {
    const result = new Uint32Array(this.#count);
    let index = 0;
    for (const i of this) result[index++] = i;
    return result;
  }
}

/** An immutable, nullable column. Slices use checked half-open bounds. */
export abstract class Vector<T = unknown> implements Iterable<T | null> {
  readonly length: number;
  readonly encoding: VectorEncoding;

  protected constructor(length: number, encoding: VectorEncoding = 'custom') {
    checkLength(length);
    this.length = length;
    this.encoding = encoding;
  }

  abstract get(i: number): T | null;

  isNullAt(i: number): boolean {
    return this.get(i) === null;
  }

  slice(start: number, end = this.length): Vector<T> {
    checkSlice(start, end, this.length);
    if (start === 0 && end === this.length) return this;
    return new SliceVector(this, start, end);
  }

  take(indices: RowSelection): Vector<T> {
    return new DictionaryVector(this, indices);
  }

  *[Symbol.iterator](): IterableIterator<T | null> {
    for (let i = 0; i < this.length; i++) yield this.get(i);
  }

  toArray(): (T | null)[] {
    const result = new Array<T | null>(this.length);
    for (let i = 0; i < this.length; i++) result[i] = this.get(i);
    return result;
  }

  /** Visit the physical columns behind views while keeping lazy inputs deferred. */
  *baseVectors(): IterableIterator<Vector<T>> {
    yield this;
  }

  static concat<T>(vectors: readonly Vector<T>[]): Vector<T> {
    const parts = vectors.filter((v) => v.length > 0);
    if (parts.length === 0) return new FlatVector<T>([]);
    return parts.length === 1 ? parts[0] : new ConcatVector(parts);
  }
}

class SliceVector<T> extends Vector<T> {
  readonly base: Vector<T>;
  readonly start: number;

  constructor(base: Vector<T>, start: number, end: number) {
    super(end - start, 'slice');
    this.start = base instanceof SliceVector ? base.start + start : start;
    this.base = base instanceof SliceVector ? base.base : base;
  }

  override *baseVectors(): IterableIterator<Vector<T>> {
    yield* this.base.baseVectors();
  }

  override isNullAt(i: number): boolean {
    checkIndex(i, this.length);
    return this.base.isNullAt(this.start + i);
  }

  get(i: number): T | null {
    checkIndex(i, this.length);
    return this.base.get(this.start + i);
  }
}

class ConcatVector<T> extends Vector<T> {
  readonly #parts: readonly Vector<T>[];
  readonly #ends: Uint32Array;
  #current = 0;

  constructor(parts: readonly Vector<T>[]) {
    super(
      parts.reduce((n, part) => n + part.length, 0),
      'concat',
    );
    this.#parts = parts;
    let end = 0;
    this.#ends = Uint32Array.from(parts, (part) => (end += part.length));
  }

  override *baseVectors(): IterableIterator<Vector<T>> {
    for (const part of this.#parts) yield* part.baseVectors();
  }

  get(i: number): T | null {
    checkIndex(i, this.length);
    const ends = this.#ends;
    let part = this.#current;
    if (i >= ends[part] || (part > 0 && i < ends[part - 1])) {
      let lo = 0,
        hi = ends.length - 1;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (i < ends[mid]) hi = mid;
        else lo = mid + 1;
      }
      this.#current = part = lo;
    }
    return this.#parts[part].get(i - (part === 0 ? 0 : ends[part - 1]));
  }
}

export class FlatVector<T = unknown> extends Vector<T> {
  readonly #values: ArrayLike<T | null | undefined>;

  /** With copy: false the caller transfers ownership and must leave the buffer unchanged. */
  constructor(values: ArrayLike<T | null | undefined>, { copy = true } = {}) {
    super(values?.length, 'flat');
    if (!copy) {
      this.#values = values;
      return;
    }
    // Preserve the physical width of typed input, including bigint columns and Buffer views.
    this.#values = ArrayBuffer.isView(values)
      ? (Uint8Array.prototype.slice.call(values) as unknown as ArrayLike<T>)
      : Array.prototype.slice.call(values);
  }

  get(i: number): T | null {
    checkIndex(i, this.length);
    return this.#values[i] ?? null;
  }
}

function asVector<T>(values: VectorInput<T>): Vector<T> {
  return values instanceof Vector ? values : new FlatVector<T>(values);
}

export class ConstantVector<T = unknown> extends Vector<T> {
  readonly value: T | null;

  constructor(value: T | null | undefined, length: number) {
    super(length, 'constant');
    this.value = value ?? null;
  }

  get(i: number): T | null {
    checkIndex(i, this.length);
    return this.value;
  }

  override slice(start: number, end = this.length): ConstantVector<T> {
    checkSlice(start, end, this.length);
    return new ConstantVector(this.value, end - start);
  }
}

export class DictionaryVector<T = unknown> extends Vector<T> {
  readonly base: Vector<T>;
  readonly indices: RowIndices;

  constructor(base: Vector<T>, indices: RowSelection) {
    const mapping = RowIndices.forLength(base.length, indices);
    super(mapping.length, 'dictionary');
    this.base = base;
    this.indices = mapping;
  }

  override *baseVectors(): IterableIterator<Vector<T>> {
    yield* this.base.baseVectors();
  }

  override isNullAt(i: number): boolean {
    const index = this.indices.get(i);
    return index === null || this.base.isNullAt(index);
  }

  get(i: number): T | null {
    const index = this.indices.get(i);
    return index === null ? null : this.base.get(index);
  }
}

export class LazyVector<T = unknown> extends Vector<T> {
  #load?: () => VectorInput<T>;
  #values?: Vector<T>;
  #loading = false;
  #failure?: VeloxError;

  constructor(length: number, load: () => VectorInput<T>) {
    super(length, 'lazy');
    if (typeof load !== 'function') throw new VeloxError('INVALID_ARGUMENT', 'Expected a vector loader');
    this.#load = load;
  }

  get loaded(): boolean {
    return this.#values !== undefined;
  }

  get(i: number): T | null {
    checkIndex(i, this.length);
    if (this.#loading) throw new VeloxError('EXECUTION', 'Recursive lazy vector load');
    if (this.#failure) throw this.#failure;
    this.#loading = true;
    try {
      if (!this.#values) {
        try {
          const values = asVector(this.#load!());
          if (values === this) throw new VeloxError('EXECUTION', 'Recursive lazy vector load');
          if (values.length !== this.length)
            throw new VeloxError('SCHEMA', `Loader returned ${values.length} rows, expected ${this.length}`);
          this.#values = values;
        } catch (error) {
          this.#failure =
            error instanceof VeloxError
              ? error
              : new VeloxError('EXECUTION', 'Lazy vector load failed', error);
          throw this.#failure;
        } finally {
          this.#load = undefined;
        }
      }
      return this.#values.get(i);
    } finally {
      this.#loading = false;
    }
  }
}

/** Resolve nested slices and dictionaries once for repeated access to their base vector. */
export class DecodedVector<T = unknown> {
  readonly base: Vector<T>;
  readonly length: number;
  readonly #indices?: Uint32Array;

  constructor(vector: Vector<T>) {
    this.length = vector.length;
    let current = vector;
    if (current instanceof DictionaryVector || current instanceof SliceVector) {
      const indices = new Uint32Array(this.length);
      for (let i = 0; i < this.length; i++) indices[i] = i;
      while (current instanceof DictionaryVector || current instanceof SliceVector) {
        for (let i = 0; i < this.length; i++) {
          const index = indices[i];
          if (index === NULL_INDEX) continue;
          indices[i] =
            current instanceof DictionaryVector
              ? (current.indices.get(index) ?? NULL_INDEX)
              : current.start + index;
        }
        current = current.base;
      }
      this.#indices = indices;
    }
    this.base = current;
  }

  index(i: number): number | null {
    checkIndex(i, this.length);
    const index = this.#indices?.[i] ?? i;
    if (index === NULL_INDEX) return null;
    return this.base instanceof ConstantVector ? 0 : index;
  }

  get(i: number): T | null {
    const index = this.index(i);
    return index === null ? null : this.base.get(index);
  }

  isNullAt(i: number): boolean {
    const index = this.index(i);
    return index === null || this.base.isNullAt(index);
  }
}

export type Validity = ArrayLike<boolean | number>;

abstract class NestedVector<T> extends Vector<T> {
  readonly #offsets: Uint32Array;
  readonly #validity?: Uint8Array;

  protected constructor(
    encoding: 'array' | 'map',
    offsets: ArrayLike<number>,
    childLength: number,
    validity?: Validity,
  ) {
    super(offsets.length - 1, encoding);
    this.#offsets = new Uint32Array(offsets.length);
    for (let i = 0; i < offsets.length; i++) {
      const offset = offsets[i];
      if (!Number.isInteger(offset) || offset < (this.#offsets[i - 1] ?? 0) || offset > childLength)
        throw new VeloxError('BOUNDS', `Invalid ${encoding} offset ${offset} at position ${i}`);
      this.#offsets[i] = offset;
    }
    if (validity !== undefined) {
      if (validity.length !== this.length)
        throw new VeloxError('SCHEMA', 'Expected one validity flag per row');
      this.#validity = new Uint8Array(this.length);
      for (let i = 0; i < this.length; i++) {
        const flag = validity[i];
        if (flag !== true && flag !== false && flag !== 0 && flag !== 1)
          throw new VeloxError('INVALID_ARGUMENT', 'Validity flags must be boolean, 0 or 1');
        this.#validity[i] = Number(flag);
      }
    }
  }

  override isNullAt(i: number): boolean {
    checkIndex(i, this.length);
    return this.#validity?.[i] === 0;
  }

  offsetAt(i: number): number {
    checkIndex(i, this.length);
    return this.#offsets[i];
  }

  sizeAt(i: number): number {
    return this.isNullAt(i) ? 0 : this.#offsets[i + 1] - this.#offsets[i];
  }
}

/** Child ranges are [offsets[i], offsets[i + 1]). A zero validity flag marks a null array. */
export class ArrayVector<T = unknown> extends NestedVector<(T | null)[]> {
  readonly elements: Vector<T>;

  constructor(offsets: ArrayLike<number>, elements: VectorInput<T>, validity?: Validity) {
    super('array', offsets, elements.length, validity);
    this.elements = asVector(elements);
  }

  get(i: number): (T | null)[] | null {
    if (this.isNullAt(i)) return null;
    const first = this.offsetAt(i);
    return this.elements.slice(first, first + this.sizeAt(i)).toArray();
  }
}

/** Keys and values use matching child positions. Each visible map has unique, non-null keys. */
export class MapVector<K = unknown, V = unknown> extends NestedVector<Map<K, V | null>> {
  readonly keys: Vector<K>;
  readonly values: Vector<V>;

  constructor(offsets: ArrayLike<number>, keys: VectorInput<K>, values: VectorInput<V>, validity?: Validity) {
    super('map', offsets, keys.length, validity);
    if (keys.length !== values.length)
      throw new VeloxError('SCHEMA', 'Expected matching map key and value lengths');
    this.keys = asVector(keys);
    this.values = asVector(values);
  }

  get(i: number): Map<K, V | null> | null {
    if (this.isNullAt(i)) return null;
    const result = new Map<K, V | null>();
    const seen = new Set<string>();
    const first = this.offsetAt(i),
      end = first + this.sizeAt(i);
    for (let j = first; j < end; j++) {
      const key = this.keys.get(j);
      if (key == null) throw new VeloxError('TYPE', `Null map key at row ${i}`);
      const encoded = keyOf([key]);
      if (seen.has(encoded)) throw new VeloxError('TYPE', `Duplicate map key at row ${i}`);
      seen.add(encoded);
      result.set(key, this.values.get(j));
    }
    return result;
  }
}

/** A named batch of equal-length columns. An explicit length preserves zero-column rows. */
export class RowVector implements Iterable<Row> {
  readonly length: number;
  readonly names: readonly string[];
  readonly columns: Readonly<Record<string, Vector>>;

  constructor(
    columns: Readonly<Record<string, VectorInput>> | ReadonlyMap<string, VectorInput>,
    length?: number,
  ) {
    const entries = columns instanceof Map ? Array.from(columns) : Object.entries(columns);
    const vectors = entries.map(([name, values]) => {
      if (typeof name !== 'string') throw new VeloxError('SCHEMA', 'Column names must be strings');
      return [name, asVector(values)] as const;
    });
    this.length = length ?? vectors[0]?.[1].length ?? 0;
    checkLength(this.length);
    for (const [name, vector] of vectors) {
      if (vector.length !== this.length)
        throw new VeloxError('SCHEMA', `Column "${name}" has ${vector.length} rows, expected ${this.length}`);
    }
    this.columns = Object.freeze(Object.fromEntries(vectors));
    this.names = Object.freeze(Object.keys(this.columns));
  }

  column(name: string): Vector {
    if (!Object.hasOwn(this.columns, name)) throw new VeloxError('SCHEMA', `Unknown column "${name}"`);
    return this.columns[name];
  }

  get(i: number): Row {
    checkIndex(i, this.length);
    return Object.fromEntries(this.names.map((name) => [name, this.columns[name].get(i)]));
  }

  *[Symbol.iterator](): IterableIterator<Row> {
    for (let i = 0; i < this.length; i++) yield this.get(i);
  }

  slice(start: number, end = this.length): RowVector {
    checkSlice(start, end, this.length);
    if (start === 0 && end === this.length) return this;
    return new RowVector(
      new Map(this.names.map((name) => [name, this.columns[name].slice(start, end)])),
      end - start,
    );
  }

  take(indices: RowSelection): RowVector {
    const selection = RowIndices.forLength(this.length, indices);
    return new RowVector(
      new Map(this.names.map((name) => [name, this.columns[name].take(selection)])),
      selection.length,
    );
  }

  toRows(): Row[] {
    return Array.from(this);
  }

  static fromRows(rows: readonly Row[], names?: readonly string[]): RowVector {
    const keys = new Set(names);
    if (names && keys.size !== names.length) throw new VeloxError('SCHEMA', 'Duplicate column name');
    for (const row of rows) {
      if (row === null || typeof row !== 'object' || Array.isArray(row))
        throw new VeloxError('TYPE', 'Expected a row object');
      if (!names) for (const name of Object.keys(row)) keys.add(name);
    }
    const columns = new Map<string, Vector>();
    for (const name of keys) {
      columns.set(name, new FlatVector(rows.map((row) => (Object.hasOwn(row, name) ? row[name] : null))));
    }
    return new RowVector(columns, rows.length);
  }

  static concat(batches: readonly RowVector[]): RowVector {
    if (batches.length === 0) return new RowVector({});
    const { names } = batches[0];
    let length = 0;
    for (const batch of batches) {
      if (batch.names.length !== names.length || names.some((name, i) => batch.names[i] !== name))
        throw new VeloxError('SCHEMA', 'Expected identical column names and order in each batch');
      length += batch.length;
    }
    const columns = new Map(
      names.map((name) => [name, Vector.concat(batches.map((batch) => batch.columns[name]))]),
    );
    return new RowVector(columns, length);
  }
}
