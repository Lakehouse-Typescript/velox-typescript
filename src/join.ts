import { VeloxError } from './errors.js';
import { gather, node, type PlanNode } from './execution.js';
import { planJoin, type JoinKeys, type JoinOptions } from './join-plan.js';
import { rowKey, type HashKey } from './keys.js';
import { ConstantVector, RowVector } from './vector.js';

export type { JoinKeys, JoinOptions, JoinType } from './join-plan.js';

export function joinNode(
  left: PlanNode,
  right: PlanNode,
  keys: JoinKeys,
  options: JoinOptions,
  cross = false,
): PlanNode {
  const { type, filter, nullsEqual, nullAware, pairs, probeKeys, buildKeys, probeOnly, rightNames, combined } =
    planJoin(left, right, keys, options, cross);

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
      const index = new Map<HashKey, number[]>();
      const buildColumns = buildKeys.map((name) => build.column(name));
      let hasNull = false;
      for (let i = 0; i < build.length; i++) {
        const key = rowKey(buildColumns, i, !nullsEqual);
        if (!nullsEqual && key === null) {
          hasNull = true;
          continue;
        }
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
          const key = rowKey(probeColumns, i, !nullsEqual);
          const hasNullKey = key === null;
          if (nullAware && hasNullKey && build.length) continue;
          const hits = !nullsEqual && hasNullKey ? undefined : index.get(key);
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
