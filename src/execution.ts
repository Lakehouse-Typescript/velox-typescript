import { checkInteger, VeloxError } from './errors.js';
import { RowVector } from './vector.js';

export interface ExecutionOptions {
  /** Maximum number of rows in an output batch. Defaults to 1,024. */
  readonly batchSize?: number;
  /** Per operator, bound the number of rows or keys retained for processing. */
  readonly maxBufferedRows?: number;
  readonly signal?: AbortSignal;
}

export interface OperatorStats {
  readonly id: number;
  readonly operator: string;
  readonly inputRows: number;
  readonly outputRows: number;
  readonly outputBatches: number;
  readonly peakBufferedRows: number;
  /** Includes time spent waiting for upstream input, excludes time paused by downstream. */
  readonly elapsedMs: number;
}

export interface ExecutionContext {
  readonly batchSize: number;
  readonly signal?: AbortSignal;
  check(): void;
  reserve(rows: number): void;
}

export type Batches = AsyncIterable<RowVector>;
export type Run = (inputs: Batches[], context: ExecutionContext) => Batches;
export interface PlanNode {
  readonly operator: string;
  readonly detail: string;
  readonly names: readonly string[];
  readonly inputs: readonly PlanNode[];
  readonly run: Run;
}

export function fields(names: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  for (const name of names) {
    if (typeof name !== 'string' || seen.has(name))
      throw new VeloxError('SCHEMA', 'Expected unique column names, received ' + String(name));
    seen.add(name);
  }
  return Object.freeze(Object.keys(Object.fromEntries(names.map((name) => [name, true]))));
}

export function requireFields(names: readonly string[], keys: readonly string[]): void {
  for (const key of keys) {
    if (!names.includes(key)) throw new VeloxError('SCHEMA', 'Unknown column: ' + key);
  }
}

export function requireSchema(names: readonly string[], actual: readonly string[]): void {
  if (names.length !== actual.length || names.some((name, i) => actual[i] !== name)) {
    throw new VeloxError(
      'SCHEMA',
      'Expected columns ' + JSON.stringify(names) + ', received ' + JSON.stringify(actual),
    );
  }
}

export function node(
  operator: string,
  detail: string,
  names: readonly string[],
  inputs: PlanNode[],
  run: Run,
): PlanNode {
  return { operator, detail, names: fields(names), inputs, run };
}

export function explain(root: PlanNode): string {
  let id = 0;
  function visit(plan: PlanNode, depth: number): string {
    const label =
      '  '.repeat(depth) + '[' + id++ + '] ' + plan.operator + (plan.detail ? ' ' + plan.detail : '');
    return [label, ...plan.inputs.map((input) => visit(input, depth + 1))].join('\n');
  }
  return visit(root, 0);
}

export function execute(root: PlanNode, options: ExecutionOptions, stats?: OperatorStats[]): Batches {
  const { batchSize = 1024, maxBufferedRows, signal } = options;
  checkInteger(batchSize, 'batchSize', 1);
  if (maxBufferedRows !== undefined) checkInteger(maxBufferedRows, 'maxBufferedRows');
  function check(): void {
    if (signal?.aborted) throw new VeloxError('CANCELLED', 'Query cancelled', signal.reason);
  }
  let id = 0;
  function open(plan: PlanNode): Batches {
    const record = {
      id: id++,
      operator: plan.operator,
      inputRows: 0,
      outputRows: 0,
      outputBatches: 0,
      peakBufferedRows: 0,
      elapsedMs: 0,
    };
    stats?.push(record);
    const inputs = plan.inputs.map((child) => {
      const input = open(child);
      if (!stats) return input;
      return (async function* () {
        for await (const batch of input) {
          record.inputRows += batch.length;
          yield batch;
        }
      })();
    });
    const context: ExecutionContext = {
      batchSize,
      signal,
      check,
      reserve(rows) {
        check();
        if (maxBufferedRows !== undefined && rows > maxBufferedRows)
          throw new VeloxError(
            'RESOURCE_LIMIT',
            plan.operator + ' exceeded maxBufferedRows (' + maxBufferedRows + ')',
          );
        record.peakBufferedRows = Math.max(record.peakBufferedRows, rows);
      },
    };
    return (async function* () {
      let start = stats ? performance.now() : 0;
      try {
        check();
        for await (const batch of plan.run(inputs, context)) {
          check();
          if (!(batch instanceof RowVector))
            throw new VeloxError('TYPE', plan.operator + ' expected a RowVector');
          requireSchema(plan.names, batch.names);
          for (let i = 0; i < batch.length; i += batchSize) {
            const output =
              i === 0 && batch.length <= batchSize
                ? batch
                : batch.slice(i, Math.min(i + batchSize, batch.length));
            if (stats) {
              record.outputRows += output.length;
              record.outputBatches++;
              record.elapsedMs += performance.now() - start;
            }
            try {
              yield output;
            } finally {
              if (stats) start = performance.now();
            }
            check();
          }
        }
        check();
      } catch (error) {
        check();
        if (error instanceof VeloxError) throw error;
        throw new VeloxError(
          'EXECUTION',
          plan.operator + ': ' + (error instanceof Error ? error.message : String(error)),
          error,
        );
      } finally {
        if (stats) record.elapsedMs += performance.now() - start;
      }
    })();
  }
  return open(root);
}

export async function gather(
  input: Batches,
  names: readonly string[],
  context: ExecutionContext,
): Promise<RowVector> {
  let count = 0;
  const chunks: RowVector[] = [];
  for await (const batch of input) {
    count += batch.length;
    context.reserve(count);
    chunks.push(batch);
  }
  return chunks.length ? RowVector.concat(chunks) : RowVector.fromRows([], names);
}
