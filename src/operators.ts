import { checkInteger, VeloxError } from './errors.js';
import { fields, gather, node, requireFields, requireSchema, type PlanNode } from './execution.js';
import { keyOf } from './keys.js';
import { compareKey, normalizeOrder, rowComparator, type SortKey } from './order.js';
import { RowVector } from './vector.js';

export type OrderBy<K extends string = string> = K | SortKey | readonly (K | SortKey)[];

interface RankedRow {
  keys: unknown[];
  position: number;
  batch: RowVector;
  index: number;
}

// The least desirable retained row sits at the root. Input order breaks ties,
// so TopN and a stable full sort followed by Limit return the same rows.
function topNHeap(keys: readonly SortKey[], limit: number) {
  const heap: RankedRow[] = [];
  function compare(a: RankedRow, b: RankedRow): number {
    for (let i = 0; i < keys.length; i++) {
      const cmp = compareKey(a.keys[i], b.keys[i], keys[i]);
      if (cmp) return cmp;
    }
    return a.position - b.position;
  }
  let position = 0;
  function addBatch(batch: RowVector) {
    const columns = keys.map((key) => key.expr.evaluate(batch));
    for (let i = 0; i < batch.length; i++) {
      const candidate = {
        keys: columns.map((column) => column.get(i)),
        position: position++,
        batch,
        index: i,
      };
      if (heap.length === limit && compare(candidate, heap[0]) >= 0) continue;
      if (heap.length < limit) {
        let index = heap.length;
        while (index > 0) {
          const parent = Math.floor((index - 1) / 2);
          if (compare(candidate, heap[parent]) <= 0) break;
          heap[index] = heap[parent];
          index = parent;
        }
        heap[index] = candidate;
      } else {
        let index = 0;
        while (2 * index + 1 < limit) {
          let child = 2 * index + 1;
          if (child + 1 < limit && compare(heap[child + 1], heap[child]) > 0) child++;
          if (compare(heap[child], candidate) <= 0) break;
          heap[index] = heap[child];
          index = child;
        }
        heap[index] = candidate;
      }
    }
  }
  return { heap, addBatch, compare };
}

// Gather only retained rows from each input batch. A final permutation
// restores heap order while leaving unreferenced payload columns unloaded.
function gatherRanked(rows: readonly RankedRow[]): RowVector {
  const groups = new Map<RowVector, { indices: number[]; positions: number[] }>();
  rows.forEach(({ batch, index }, position) => {
    let group = groups.get(batch);
    if (!group) {
      group = { indices: [], positions: [] };
      groups.set(batch, group);
    }
    group.indices.push(index);
    group.positions.push(position);
  });
  const order = new Uint32Array(rows.length);
  const selected: RowVector[] = [];
  let offset = 0;
  for (const [batch, { indices, positions }] of groups) {
    selected.push(batch.take(indices));
    for (const position of positions) order[position] = offset++;
  }
  return selected.length === 1 ? selected[0] : RowVector.concat(selected).take(order);
}

export function sortNode(source: PlanNode, by: OrderBy, limit?: number): PlanNode {
  const keys = normalizeOrder(Array.isArray(by) ? by : [by]);
  if (!keys.length) throw new VeloxError('INVALID_ARGUMENT', 'Expected at least one ordering key');
  for (const key of keys) key.expr.validate(source.names);
  const detail = keys.map((key) => key.expr + ' ' + key.direction + ' nulls ' + key.nulls).join(', ');
  if (limit !== undefined) {
    checkInteger(limit, 'TopN count');
    return node('TopN', limit + ' by ' + detail, source.names, [source], async function* ([input], ctx) {
      if (!limit) return;
      const { heap, addBatch, compare } = topNHeap(keys, limit);
      for await (const batch of input) {
        ctx.reserve(Math.min(limit, heap.length + batch.length));
        addBatch(batch);
      }
      heap.sort(compare);
      for (let i = 0; i < heap.length; i += ctx.batchSize) {
        yield gatherRanked(heap.slice(i, i + ctx.batchSize));
      }
    });
  }
  return node('OrderBy', detail, source.names, [source], async function* ([input], ctx) {
    const batch = await gather(input, source.names, ctx);
    if (!batch.length) return;
    const order = Array.from({ length: batch.length }, (_, i) => i).sort(rowComparator(batch, keys));
    for (let i = 0; i < order.length; i += ctx.batchSize) yield batch.take(order.slice(i, i + ctx.batchSize));
  });
}

export function limitNode(source: PlanNode, count: number, offset: number): PlanNode {
  checkInteger(count, 'Limit');
  checkInteger(offset, 'Offset');
  return node('Limit', count + ' offset ' + offset, source.names, [source], async function* ([input]) {
    let skip = offset,
      remaining = count;
    if (!remaining) return;
    for await (const batch of input) {
      if (skip >= batch.length) {
        skip -= batch.length;
        continue;
      }
      const size = Math.min(remaining, batch.length - skip);
      yield batch.slice(skip, skip + size);
      remaining -= size;
      if (!remaining) return;
      skip = 0;
    }
  });
}

export function distinctNode(source: PlanNode, names: readonly string[]): PlanNode {
  const keys = fields(names);
  requireFields(source.names, keys);
  return node('Distinct', keys.join(', '), source.names, [source], async function* ([input], ctx) {
    const seen = new Set<string>();
    for await (const batch of input) {
      const columns = keys.map((name) => batch.column(name));
      const indices: number[] = [];
      for (let i = 0; i < batch.length; i++) {
        const key = keyOf(columns.map((column) => column.get(i)));
        if (!seen.has(key)) {
          ctx.reserve(seen.size + 1);
          seen.add(key);
          indices.push(i);
        }
      }
      if (indices.length) yield batch.take(indices);
    }
  });
}

export function setNode(
  source: PlanNode,
  other: PlanNode,
  op: 'UnionAll' | 'Intersect' | 'Except',
  all: boolean,
): PlanNode {
  requireSchema(source.names, other.names);
  return node(
    op,
    all && op !== 'UnionAll' ? 'all' : '',
    source.names,
    [source, other],
    async function* ([left, right], ctx) {
      if (op === 'UnionAll') {
        yield* left;
        yield* right;
        return;
      }
      const counts = new Map<string, number>();
      for await (const batch of right) {
        const columns = batch.names.map((name) => batch.column(name));
        for (let i = 0; i < batch.length; i++) {
          const key = keyOf(columns.map((c) => c.get(i)));
          counts.set(key, (counts.get(key) ?? 0) + 1);
          ctx.reserve(counts.size);
        }
      }
      for await (const batch of left) {
        const columns = batch.names.map((name) => batch.column(name));
        const indices: number[] = [];
        for (let i = 0; i < batch.length; i++) {
          const key = keyOf(columns.map((c) => c.get(i)));
          const count = counts.get(key) ?? 0;
          if (op === 'Intersect' ? count > 0 : count === 0) indices.push(i);
          if (all) {
            if (count > 0) counts.set(key, count - 1);
          } else if (op === 'Intersect') {
            counts.delete(key);
          } else if (!count) {
            // Track previously emitted EXCEPT keys as well as the build keys.
            counts.set(key, 1);
            ctx.reserve(counts.size);
          }
        }
        if (indices.length) yield batch.take(indices);
      }
    },
  );
}

export interface UnnestOptions {
  /** Name of the output column holding one-based array positions. */
  readonly ordinality?: string;
  /** Emit a null-extended row for an empty or null array. */
  readonly outer?: boolean;
}

export function unnestNode(source: PlanNode, name: string, as: string, options: UnnestOptions): PlanNode {
  requireFields(source.names, [name]);
  const { ordinality, outer = false } = options;
  const retained = source.names.filter((n) => n !== name);
  const names = fields([...retained, as, ...(ordinality !== undefined ? [ordinality] : [])]);
  return node('Unnest', name + ' as ' + as, names, [source], async function* ([input], ctx) {
    for await (const batch of input) {
      const array = batch.column(name);
      let indices: number[] = [],
        values: unknown[] = [],
        positions: (number | null)[] = [];
      function flush() {
        const selected = batch.take(indices);
        const output = new RowVector(
          Object.fromEntries([
            ...retained.map((n) => [n, selected.column(n)]),
            [as, values],
            ...(ordinality === undefined ? [] : [[ordinality, positions]]),
          ]),
          indices.length,
        );
        indices = [];
        values = [];
        positions = [];
        return output;
      }
      for (let i = 0; i < batch.length; i++) {
        const items = array.get(i);
        if (items !== null && !Array.isArray(items))
          throw new VeloxError('TYPE', 'Expected an array in ' + name);
        const length = items?.length ?? 0;
        for (let j = 0; j < Math.max(outer ? 1 : 0, length); j++) {
          indices.push(i);
          values.push(items?.[j] ?? null);
          if (ordinality !== undefined) positions.push(length ? j + 1 : null);
          if (indices.length === ctx.batchSize) yield flush();
        }
      }
      if (indices.length) yield flush();
    }
  });
}
