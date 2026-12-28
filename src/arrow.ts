import {
  RecordBatch,
  Table,
  Vector as ArrowVector,
  field,
  openIPCFile,
  readIPCStream,
  schema,
  schemaEquals,
  tableFromIPC,
  tableToIPC,
  vectorFromArray,
  writeIPCStream,
  type DataType,
  type Metadata,
  type IPCReadOptions,
  type IPCWriteOptions,
  type Schema,
} from 'arrow-typescript';
import { VeloxError } from './errors.js';
import { fields, requireSchema, type ExecutionContext, type ExecutionOptions } from './execution.js';
import { scan, type PlanBuilder } from './plan.js';
import { DictionaryVector, RowVector, Vector } from './vector.js';

export type IPCStreamSource = (context: ExecutionContext) => Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
export type IPCOutputOptions = ExecutionOptions & IPCWriteOptions;
export type IPCBufferOptions = IPCOutputOptions & { format?: 'file' | 'stream' };

function arrowError(code: 'IO' | 'SCHEMA', error: unknown): never {
  if (error instanceof VeloxError) throw error;
  throw new VeloxError(code, 'Arrow: ' + (error instanceof Error ? error.message : String(error)), error);
}

/** A view over Arrow's own buffers, including encoded dictionaries and sliced vectors. */
class ArrowColumn extends Vector {
  readonly source: ArrowVector;

  readonly metadata: Metadata;

  constructor(source: ArrowVector, metadata: Metadata) {
    super(source.length);
    this.source = source;
    this.metadata = metadata;
  }

  get(i: number): unknown {
    if (!Number.isInteger(i) || i < 0 || i >= this.length)
      throw new VeloxError('BOUNDS', `Row index ${i} outside [0, ${this.length})`);
    return this.source.get(i);
  }

  override slice(start: number, end = this.length): Vector {
    if (start === 0 && end === this.length) return this;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || end > this.length)
      throw new VeloxError('BOUNDS', `Invalid slice [${start}, ${end}) for ${this.length} rows`);
    return new ArrowColumn(this.source.slice(start, end), this.metadata);
  }
}

function wrap(batch: RecordBatch): RowVector {
  const columns = batch.schema.fields.map(({ name }, i) => [
    name,
    new ArrowColumn(batch.columns[i], batch.metadata),
  ]);
  return new RowVector(Object.fromEntries(columns), batch.numRows);
}

// Only the original scan has an exact Arrow schema, including schema-only input.
// Derived plans can change types, names and nullability.
const sources = new WeakMap<object, { schema: Schema; fileMetadata?: Metadata }>();

function arrowScan(
  expected: Schema,
  source: (ctx: ExecutionContext) => Iterable<RecordBatch> | AsyncIterable<RecordBatch>,
  fileMetadata?: Metadata,
): PlanBuilder {
  const names = expected.fields.map((f) => f.name);
  const plan = scan(
    names,
    async function* (context) {
      try {
        for await (const batch of source(context)) {
          context.check();
          if (batch.schema !== expected && !schemaEquals(batch.schema, expected))
            throw new VeloxError('SCHEMA', 'Arrow batch differs from the declared schema');
          yield wrap(batch);
        }
      } catch (error) {
        arrowError('IO', error);
      }
    },
    'Arrow [' + names.join(', ') + ']',
  );
  sources.set(plan, { schema: expected, fileMetadata });
  return plan;
}

export function fromArrow(input: Table | RecordBatch): PlanBuilder {
  return 'batches' in input
    ? arrowScan(input.schema, () => input.batches, input.fileMetadata)
    : arrowScan(input.schema, () => [input]);
}

/** File scans open the footer once and decode record batches as downstream demand arrives. */
export function fromIPC(input: Uint8Array | ArrayBuffer, options: IPCReadOptions = {}): PlanBuilder {
  try {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (bytes.length >= 6 && Buffer.from(bytes.buffer, bytes.byteOffset, 6).toString('latin1') === 'ARROW1') {
      const file = openIPCFile(bytes, options);
      return arrowScan(
        file.schema,
        function* () {
          for (let i = 0; i < file.numRecordBatches; i++) yield file.readBatch(i);
        },
        file.fileMetadata,
      );
    }
    return fromArrow(tableFromIPC(bytes, options));
  } catch (error) {
    return arrowError('IO', error);
  }
}

/** Supply a fresh stream per execution and the projected schema expected from each batch. */
export function fromIPCStream(
  expected: Schema,
  source: IPCStreamSource,
  options: IPCReadOptions = {},
): PlanBuilder {
  const snapshot = { ...options, columns: options.columns?.slice() };
  return arrowScan(expected, (context) => readIPCStream(source(context), snapshot));
}

function recordBatch(batch: RowVector, expected: Schema): RecordBatch {
  try {
    const columns = expected.fields.map(({ name, type }) => {
      const vector = batch.column(name);
      if (vector instanceof ArrowColumn && schemaEquals(vector.source.type, type)) return vector.source;
      return vectorFromArray(vector.toArray(), type);
    });
    const first = batch.columns[batch.names[0]];
    const metadata = first instanceof ArrowColumn ? first.metadata : undefined;
    return new RecordBatch(expected, columns, batch.length, metadata);
  } catch (error) {
    return arrowError('SCHEMA', error);
  }
}

async function* records(batches: AsyncIterable<RowVector>, expected: Schema): AsyncGenerator<RecordBatch> {
  for await (const batch of batches) yield recordBatch(batch, expected);
}

// A filter or sort can wrap Arrow data in several levels of dictionaries,
// slices and concatenations. Preserve the physical type when every base agrees.
function arrowType(parts: readonly Vector[]): DataType | undefined {
  let type: DataType | undefined;
  // Sorted output batches often gather from the same concatenated input.
  const visited = new Set<Vector>();
  for (let part of parts) {
    while (part instanceof DictionaryVector) part = part.base;
    if (visited.has(part)) continue;
    visited.add(part);
    for (const base of part.baseVectors()) {
      if (!(base instanceof ArrowColumn)) return undefined;
      if (type !== undefined && !schemaEquals(type, base.source.type)) return undefined;
      type = base.source.type;
    }
  }
  return type;
}

/** Infer across the complete result so null-only batches and empty lists share the final type. */
function inferTable(names: readonly string[], batches: readonly RowVector[]): Table {
  try {
    const columns = names.map((name) => {
      const parts = batches.map((batch) => batch.column(name));
      const type = arrowType(parts);
      if (type !== undefined) {
        const chunks = parts.map((part) =>
          part instanceof ArrowColumn ? part.source : vectorFromArray(part.toArray(), type),
        );
        return { type, chunks };
      }
      const column = vectorFromArray(Vector.concat(parts).toArray());
      let offset = 0;
      const chunks = parts.map((part) => {
        const start = offset;
        offset += part.length;
        return column.slice(start, offset);
      });
      return { type: column.type, chunks };
    });
    const inferred = schema(names.map((name, i) => field(name, columns[i].type)));
    const output = batches.map(
      (batch, i) =>
        new RecordBatch(
          inferred,
          columns.map((column) => column.chunks[i]),
          batch.length,
        ),
    );
    return new Table(inferred, output);
  } catch (error) {
    return arrowError('SCHEMA', error);
  }
}

function checkFields(names: readonly string[], expected: Schema): void {
  requireSchema(names, fields(expected.fields.map((f) => f.name)));
}

export async function toArrow<R extends object>(
  plan: PlanBuilder<R>,
  expected?: Schema,
  options: ExecutionOptions = {},
): Promise<Table> {
  const source = sources.get(plan);
  const output = expected ?? source?.schema;
  if (output) {
    checkFields(plan.names, output);
    const batches: RecordBatch[] = [];
    for await (const batch of records(plan.batches(options), output)) batches.push(batch);
    return new Table(output, batches, source?.fileMetadata);
  }
  const batches: RowVector[] = [];
  for await (const batch of plan.batches(options)) batches.push(batch);
  return inferTable(plan.names, batches);
}

export async function toIPC<R extends object>(
  plan: PlanBuilder<R>,
  expected?: Schema,
  options: IPCBufferOptions = {},
): Promise<Uint8Array> {
  const { format = 'stream', ...writer } = options;
  if (format !== 'stream' && format !== 'file')
    throw new VeloxError('INVALID_ARGUMENT', 'Expected IPC format stream or file');
  const table = await toArrow(plan, expected, options);
  try {
    return tableToIPC(table, format, writer);
  } catch (error) {
    return arrowError('IO', error);
  }
}

/** Each pull requests more encoded bytes. Closing the iterator also closes the plan. */
export async function* ipcChunks<R extends object>(
  plan: PlanBuilder<R>,
  expected: Schema,
  options: IPCOutputOptions = {},
): AsyncGenerator<Uint8Array> {
  checkFields(plan.names, expected);
  const batches = records(plan.batches(options), expected);
  try {
    for await (const chunk of writeIPCStream(expected, batches, options)) {
      if (options.signal?.aborted)
        throw new VeloxError('CANCELLED', 'Arrow operation cancelled', options.signal.reason);
      yield chunk;
    }
  } catch (error) {
    arrowError('IO', error);
  }
}
