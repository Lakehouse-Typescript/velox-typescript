import { VeloxError } from './errors.js';
import { fields, gather, node, requireFields, type PlanNode } from './execution.js';
import { Expr } from './expression.js';
import { keyOf } from './keys.js';
import { ConstantVector, RowVector } from './vector.js';

export type JoinType = 'inner' | 'left' | 'right' | 'full' | 'semi' | 'anti';

export interface JoinOptions {
  readonly type?: JoinType;
  /** Prefix all build-side names. By default, only collisions gain "right.". */
  readonly rightPrefix?: string;
  /** Additional ON condition over the combined columns. */
  readonly filter?: Expr;
  /** Match null keys as in IS NOT DISTINCT FROM. */
  readonly nullsEqual?: boolean;
  /** Use SQL NOT IN semantics for a single-key anti join. */
  readonly nullAware?: boolean;
}

export type JoinKeys<L extends string = string, R extends string = string> =
  readonly (L & R)[] | Readonly<Partial<Record<L, R>>>;

export function joinNode(
  left: PlanNode,
  right: PlanNode,
  keys: JoinKeys,
  options: JoinOptions,
  cross = false,
): PlanNode {
  const { type = 'inner', rightPrefix, filter, nullsEqual = false, nullAware = false } = options;
  if (!['inner', 'left', 'right', 'full', 'semi', 'anti'].includes(type))
    throw new VeloxError('INVALID_ARGUMENT', 'Invalid join type: ' + type);
  if (
    keys === null ||
    typeof keys !== 'object' ||
    (filter !== undefined && !(filter instanceof Expr)) ||
    (rightPrefix !== undefined && typeof rightPrefix !== 'string') ||
    typeof nullsEqual !== 'boolean' ||
    typeof nullAware !== 'boolean'
  )
    throw new VeloxError('INVALID_ARGUMENT', 'Invalid join keys or options');
  const pairs: [string, string][] = Array.isArray(keys)
    ? keys.map((name) => [name, name])
    : Object.entries(keys).map(([name, target]) => {
        if (typeof target !== 'string')
          throw new VeloxError('INVALID_ARGUMENT', 'Expected a build column for ' + name);
        return [name, target];
      });
  if (!cross && !pairs.length) throw new VeloxError('INVALID_ARGUMENT', 'Hash join needs at least one key');
  if (nullAware && (type !== 'anti' || pairs.length !== 1 || nullsEqual || filter))
    throw new VeloxError(
      'INVALID_ARGUMENT',
      'nullAware requires a single-key anti join with ordinary key equality and no filter',
    );
  const probeKeys = pairs.map(([key]) => key);
  const buildKeys = pairs.map(([, key]) => key);
  requireFields(left.names, probeKeys);
  requireFields(right.names, buildKeys);
  const probeOnly = type === 'semi' || type === 'anti';
  const rightNames = right.names.map((name) =>
    rightPrefix !== undefined ? rightPrefix + name : left.names.includes(name) ? 'right.' + name : name,
  );
  const combined = probeOnly && !filter ? left.names : fields([...left.names, ...rightNames]);
  filter?.validate(combined);

  function combine(
    probe: RowVector | undefined,
    build: RowVector,
    l: number[] | undefined,
    r: (number | null)[],
  ): RowVector {
    const leftRows = probe && l ? probe.take(l) : undefined;
    const rightRows = build.take(r);
    return new RowVector(
      Object.fromEntries([
        ...left.names.map((name) => [
          name,
          leftRows ? leftRows.column(name) : new ConstantVector(null, r.length),
        ]),
        ...right.names.map((name, i) => [rightNames[i], rightRows.column(name)]),
      ]),
      r.length,
    );
  }

  const detail = [
    type,
    pairs.map(([l, r]) => l + ' = ' + r).join(', '),
    filter?.toString(),
    nullsEqual ? 'nulls equal' : '',
    nullAware ? 'null aware' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return node(
    cross ? 'CrossJoin' : 'HashJoin',
    detail,
    probeOnly ? left.names : combined,
    [left, right],
    async function* ([probeInput, buildInput], ctx) {
      const build = await gather(buildInput, right.names, ctx);
      const index = new Map<string, number[]>();
      const buildColumns = buildKeys.map((name) => build.column(name));
      let hasNull = false;
      for (let i = 0; i < build.length; i++) {
        const values = buildColumns.map((column) => column.get(i));
        if (!nullsEqual && values.includes(null)) {
          hasNull = true;
          continue;
        }
        const key = keyOf(values);
        const bucket = index.get(key);
        if (bucket) bucket.push(i);
        else index.set(key, [i]);
      }
      if (nullAware && hasNull) return;
      const matched = type === 'right' || type === 'full' ? new Uint8Array(build.length) : undefined;
      for await (const probe of probeInput) {
        const probeColumns = probeKeys.map((name) => probe.column(name));
        let l: number[] = [];
        let r: (number | null)[] = [];
        for (let i = 0; i < probe.length; i++) {
          const values = probeColumns.map((column) => column.get(i));
          const hasNullKey = values.includes(null);
          if (nullAware && hasNullKey && build.length) continue;
          const hits = !nullsEqual && hasNullKey ? undefined : index.get(keyOf(values));
          let any = false;
          if (hits && probeOnly && !filter) any = true;
          else if (hits) {
            // Existence joins stop evaluating the predicate at the first match.
            // A later candidate may fail, so keep this independent of batch size.
            const width = probeOnly ? 1 : ctx.batchSize;
            for (let start = 0; start < hits.length; start += width) {
              const end = Math.min(start + width, hits.length);
              const pass = filter?.evaluate(
                combine(probe, build, Array(end - start).fill(i), hits.slice(start, end)),
              );
              for (let j = start; j < end; j++) {
                if (pass) {
                  const ok = pass.get(j - start);
                  if (ok === null || ok === false) continue;
                  if (ok !== true) throw new VeloxError('TYPE', 'Join filter must evaluate to a boolean');
                }
                any = true;
                if (probeOnly) break;
                const b = hits[j];
                if (matched) matched[b] = 1;
                l.push(i);
                r.push(b);
                if (l.length === ctx.batchSize) {
                  yield combine(probe, build, l, r);
                  l = [];
                  r = [];
                }
              }
              if (any && probeOnly) break;
            }
          }
          if (probeOnly) {
            if (any === (type === 'semi')) l.push(i);
          } else if (!any && (type === 'left' || type === 'full')) {
            l.push(i);
            r.push(null);
            if (l.length === ctx.batchSize) {
              yield combine(probe, build, l, r);
              l = [];
              r = [];
            }
          }
        }
        if (l.length) yield probeOnly ? probe.take(l) : combine(probe, build, l, r);
      }
      if (matched) {
        let pending: number[] = [];
        for (let i = 0; i < build.length; i++) {
          if (!matched[i]) pending.push(i);
          if (pending.length === ctx.batchSize) {
            yield combine(undefined, build, undefined, pending);
            pending = [];
          }
        }
        if (pending.length) yield combine(undefined, build, undefined, pending);
      }
    },
  );
}
