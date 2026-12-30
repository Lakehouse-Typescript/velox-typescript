import type { Metadata, Primitive } from 'arrow-typescript';
import { agg, type Aggregate } from './aggregate.js';
import { VeloxError } from './errors.js';
import { col, type Expr } from './expression.js';
import type { PlanBuilder } from './plan.js';
import type { QueryAggregate, QueryJoin } from './substrait.js';

export interface Bound {
  expr: Expr;
  type: Primitive;
  nullable: boolean;
  metadata?: Metadata;
}

export interface Relation {
  plan: PlanBuilder;
  columns: Bound[];
}

function checkIndex(index: number, columns: Bound[]): void {
  if (!Number.isInteger(index) || index < 0 || index >= columns.length)
    throw new VeloxError('SCHEMA', 'Unknown Substrait field index: ' + index);
}

// An Arrow scan usually already exposes the needed vectors. Bind those by
// name without introducing a Project per batch. Expressions and repeated
// aliases get distinct slots, keyed by the input ordinal.
function materialize(input: Relation, selected?: Set<number>) {
  if (selected?.size === 0) return { plan: input.plan, names: [] };
  const direct = input.columns.map(({ expr }) => (expr.node.kind === 'column' ? expr.node.name : undefined));
  if (
    (selected || direct.length === input.plan.names.length) &&
    direct.every((name): name is string => name !== undefined) &&
    new Set(direct).size === direct.length
  )
    return { plan: input.plan, names: direct };
  const names = input.columns.map((_, i) => 'v' + i);
  const slots = selected ?? input.columns.keys();
  const expressions = Object.fromEntries(Array.from(slots, (i) => [names[i], input.columns[i].expr]));
  return { plan: input.plan.project(expressions), names };
}

function unusedPrefix(names: readonly string[], prefix: string): string {
  while (names.some((name) => name.startsWith(prefix))) prefix = '_' + prefix;
  return prefix;
}

export function joinRelations(query: QueryJoin, left: Relation, right: Relation): Relation {
  if (query.joinType !== 'inner' && query.joinType !== 'left')
    throw new VeloxError('INVALID_ARGUMENT', 'Expected an inner or left Substrait join');
  if (!Array.isArray(query.keys) || !query.keys.length)
    throw new VeloxError('INVALID_ARGUMENT', 'Substrait join needs equality keys');
  const probeInput = materialize(left);
  const buildInput = materialize(right);
  const keys = new Map<string, string>();
  const targets = new Set<string>();
  for (const key of query.keys) {
    checkIndex(key?.left, left.columns);
    checkIndex(key?.right, right.columns);
    if (query.left.fields[key.left].type !== query.right.fields[key.right].type)
      throw new VeloxError('TYPE', 'Substrait join keys must have matching types');
    const probe = probeInput.names[key.left],
      build = buildInput.names[key.right];
    if (keys.get(probe) === build) continue;
    if (keys.has(probe) || targets.has(build))
      throw new VeloxError('SCHEMA', 'Expected distinct Substrait join key positions');
    keys.set(probe, build);
    targets.add(build);
  }
  const rightPrefix = unusedPrefix(probeInput.names, 'r.');
  const plan = probeInput.plan.hashJoin(buildInput.plan, Object.fromEntries(keys), {
    type: query.joinType,
    rightPrefix,
  });
  const columns = [
    ...left.columns.map((column, i) => ({ ...column, expr: col(probeInput.names[i]) })),
    ...right.columns.map((column, i) => ({
      ...column,
      expr: col(rightPrefix + buildInput.names[i]),
      nullable: query.joinType === 'left' || column.nullable,
    })),
  ];
  return { plan, columns };
}

export function aggregateRelation(query: QueryAggregate, input: Relation): Relation {
  if (!Array.isArray(query.groupBy) || !Array.isArray(query.measures))
    throw new VeloxError('INVALID_ARGUMENT', 'Expected Substrait groups and measures');
  if (new Set(query.groupBy).size !== query.groupBy.length)
    throw new VeloxError('SCHEMA', 'Expected distinct Substrait grouping positions');
  const selected = new Set<number>(query.groupBy);
  for (const measure of query.measures) if (measure?.index !== undefined) selected.add(measure.index);
  for (const index of selected) checkIndex(index, input.columns);
  const { plan, names } = materialize(input, selected);
  const columns: Bound[] = [];
  const groups = query.groupBy.map((index) => {
    const field = input.columns[index];
    const name = names[index];
    columns.push({ ...field, expr: col(name) });
    return name;
  });
  const prefix = unusedPrefix(groups, 'm');
  const measures: Record<string, Aggregate> = {};
  for (const [i, measure] of query.measures.entries()) {
    const name = prefix + i;
    if (!measure || !['count', 'sum', 'min', 'max'].includes(measure.name))
      throw new VeloxError('INVALID_ARGUMENT', 'Unsupported Substrait measure');
    const index = measure.index;
    if (index === undefined) {
      if (measure.name !== 'count') throw new VeloxError('INVALID_ARGUMENT', 'Expected a measure input');
      measures[name] = agg.count();
    } else {
      const field = input.columns[index];
      const key = names[index];
      if (measure.name === 'count') {
        measures[name] = agg.count(key);
      } else {
        if (!['int8', 'int16', 'int32', 'int64'].includes(field.type))
          throw new VeloxError('TYPE', 'Substrait ' + measure.name + ' expects a signed integer');
        if (measure.name !== 'sum') {
          measures[name] = measure.name === 'min' ? agg.min(key) : agg.max(key);
          columns.push({ expr: col(name), type: field.type, nullable: true });
          continue;
        }
        // Widen before summing so integer totals never pass through a double.
        measures[name] = agg.sum(field.type === 'int64' ? col(key) : col(key).cast('bigint'));
      }
    }
    // Native counts are numbers. SUM uses an unbounded accumulator, so the
    // final cast also checks the i64 range before a result reaches Arrow.
    columns.push({ expr: col(name).cast('bigint'), type: 'int64', nullable: measure.name !== 'count' });
  }
  return { plan: plan.aggregate(groups, measures), columns };
}
