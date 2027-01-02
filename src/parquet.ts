import { open, type FileHandle } from 'node:fs/promises';
import {
  readParquetLayout,
  streamParquetBatches,
  writeParquetStream,
  type ParquetReadOptions,
  type ParquetSchema,
  type ParquetStreamWriteOptions,
  type RangeFile,
} from 'parquet-typescript';
import { VeloxError } from './errors.js';
import { fields, requireSchema, type ExecutionOptions } from './execution.js';
import { scan, type PlanBuilder } from './plan.js';
import { FlatVector, RowVector, type Row } from './vector.js';

export interface RangeSource {
  readonly size: number;
  readRange(offset: number, length: number, signal?: AbortSignal): Uint8Array | Promise<Uint8Array>;
}

export type ParquetSource = string | URL | Uint8Array | ArrayBuffer | RangeFile | RangeSource;

async function openRange(source: ParquetSource): Promise<{ file: RangeFile; handle?: FileHandle }> {
  if (source instanceof ArrayBuffer) {
    return openRange(new Uint8Array(source));
  }
  if (source instanceof Uint8Array) {
    return {
      file: {
        size: source.length,
        async read(offset, length) {
          return source.subarray(offset, offset + length);
        },
      },
    };
  }
  if (typeof source !== 'string' && !(source instanceof URL)) {
    if ('read' in source) {
      return { file: source };
    }
    const { size } = source;
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new VeloxError('IO', 'Invalid Parquet source size');
    }
    return {
      file: {
        size,
        async read(offset, length, signal) {
          signal?.throwIfAborted();
          const bytes = await source.readRange(offset, length, signal);
          signal?.throwIfAborted();
          if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length) {
            throw new VeloxError('IO', `Expected ${length} Parquet bytes at offset ${offset}`);
          }
          return bytes;
        },
      },
    };
  }
  const handle = await open(source, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new VeloxError('IO', 'Expected a regular Parquet file');
    const { size } = stat;
    return {
      handle,
      file: {
        size,
        async read(offset, length, signal) {
          const buffer = Buffer.allocUnsafe(length);
          let cursor = 0;
          while (cursor < length) {
            signal?.throwIfAborted();
            const { bytesRead } = await handle.read(buffer, cursor, length - cursor, offset + cursor);
            if (!bytesRead) throw new VeloxError('IO', 'Unexpected end of Parquet file');
            cursor += bytesRead;
          }
          return buffer;
        },
      },
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function ioError(error: unknown, signal?: AbortSignal): never {
  if (signal?.aborted) throw new VeloxError('CANCELLED', 'Parquet operation cancelled', signal.reason);
  if (error instanceof VeloxError) throw error;
  throw new VeloxError('IO', 'Parquet: ' + (error instanceof Error ? error.message : String(error)), error);
}

/** Inspect the footer for inferred names. Explicit projections can be planned without file I/O. */
export async function fromParquet(
  source: ParquetSource,
  options: ParquetReadOptions = {},
): Promise<PlanBuilder> {
  const snapshot = { ...options };
  const { signal, readLimits } = snapshot;
  let names: readonly string[];
  try {
    signal?.throwIfAborted();
    if (snapshot.columns) {
      // Sibling paths share one output vector. Keep the paths for the Parquet reader.
      snapshot.columns = structuredClone(snapshot.columns);
      const roots = snapshot.columns.map((column) => (typeof column === 'string' ? column : column[0]));
      names = fields(snapshot.columns.some(Array.isArray) ? [...new Set(roots)] : roots);
    } else {
      const { file, handle } = await openRange(source);
      try {
        const { tree } = await readParquetLayout(file, { signal, readLimits });
        names = fields(tree.children.map((child) => child.element.name));
      } finally {
        await handle?.close();
      }
    }
  } catch (error) {
    return ioError(error, signal);
  }
  return scan(
    names,
    async function* (ctx) {
      const request = ctx.signal && signal ? AbortSignal.any([ctx.signal, signal]) : (ctx.signal ?? signal);
      try {
        request?.throwIfAborted();
        const { file, handle } = await openRange(source);
        try {
          const settings = { ...snapshot, signal: request, batchRows: ctx.batchSize };
          for await (const { columns, rowCount } of streamParquetBatches(file, settings)) {
            const vectors = new Map<string, FlatVector>();
            for (const name of names) {
              const values = columns[name];
              if (!Object.hasOwn(columns, name) || !values)
                throw new VeloxError('SCHEMA', 'Missing Parquet column ' + name);
              vectors.set(name, new FlatVector(values, { copy: false }));
            }
            yield new RowVector(vectors, rowCount);
          }
        } finally {
          await handle?.close();
        }
      } catch (error) {
        ioError(error, request);
      }
    },
    'Parquet [' + names.join(', ') + ']',
  );
}

export type ParquetOutputOptions = ExecutionOptions & Omit<ParquetStreamWriteOptions, 'batchRows'>;

/** Stream encoded chunks with backpressure, using the query batch size for the writer. */
export async function* parquetChunks<R extends object>(
  plan: PlanBuilder<R>,
  schema: ParquetSchema,
  options: ParquetOutputOptions = {},
): AsyncGenerator<Uint8Array> {
  const { batchSize = 1024, maxBufferedRows, signal, ...writer } = options;
  requireSchema(plan.names, fields(schema.map((field) => field.name)));
  try {
    const rows = plan.rows({ batchSize, maxBufferedRows, signal }) as AsyncIterable<Row>;
    yield* writeParquetStream(schema, rows, { ...writer, batchRows: batchSize, signal });
  } catch (error) {
    ioError(error, signal);
  }
}

export async function toParquet<R extends object>(
  plan: PlanBuilder<R>,
  schema: ParquetSchema,
  options: ParquetOutputOptions = {},
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of parquetChunks(plan, schema, options)) chunks.push(chunk);
  return Buffer.concat(chunks);
}
