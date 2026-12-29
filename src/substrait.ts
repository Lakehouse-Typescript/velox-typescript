import type { Metadata, Primitive } from 'arrow-typescript';
import { arrowSources } from './arrow-sources.js';
import { VeloxError, checkInteger } from './errors.js';
import { fields, requireFields } from './execution.js';
import { call, col, lit, scalar, type Expr } from './expression.js';
import type { SortKey } from './order.js';
import { PlanBuilder } from './plan.js';

// Structural input from substrait's compileNamedTableQuery. Wire decoding belongs to the producer.
export type QueryType = 'bool' | 'i8' | 'i16' | 'i32' | 'i64' | 'string';
export type QueryFunction =
  'equal' | 'not_equal' | 'gt' | 'gte' | 'lt' | 'lte' | 'is_null' | 'is_not_null' | 'and' | 'or' | 'not';
export type QueryExpression =
  | { readonly kind: 'field'; readonly type: QueryType; readonly index: number }
  | {
      readonly kind: 'literal';
      readonly type: QueryType;
      readonly value: boolean | string | number | bigint | null;
    }
  | {
      readonly kind: 'call';
      readonly type: 'bool';
      readonly name: QueryFunction;
      readonly args: readonly QueryExpression[];
    };
export interface NamedTableQuery {
  readonly table: readonly string[];
  readonly fields: readonly { readonly name: string; readonly type: QueryType; readonly nullable: boolean }[];
  readonly filters: readonly QueryExpression[];
  readonly projection: readonly { readonly name: string; readonly expression: QueryExpression }[];
  readonly orderBy: readonly {
    readonly expression: QueryExpression;
    readonly direction:
      'ascending-null-first' | 'ascending-null-last' | 'descending-null-first' | 'descending-null-last';
  }[];
  readonly fetch?: { readonly count: number; readonly offset?: number };
}

type QueryField = NamedTableQuery['fields'][number];

const storage: Record<QueryType, readonly Primitive[]> = {
  bool: ['bool'],
  string: ['utf8', 'largeUtf8', 'utf8View'],
  i8: ['int8'],
  i16: ['int16'],
  i32: ['int32'],
  i64: ['int64'],
};

function checkType(type: QueryType): void {
  if (!Object.hasOwn(storage, type)) throw new VeloxError('TYPE', 'Unsupported Substrait type: ' + type);
}

function checkValue(type: QueryType, value: unknown, nullable: boolean, name: string): unknown {
  if (value === null && nullable) return null;
  switch (type) {
    case 'bool':
      if (typeof value === 'boolean') return value;
      break;
    case 'string':
      if (typeof value === 'string') return value;
      break;
    case 'i64':
      if (typeof value === 'bigint' && BigInt.asIntN(64, value) === value) return value;
      break;
    default: {
      const bound = type === 'i8' ? 128 : type === 'i16' ? 32768 : 2147483648;
      if (typeof value === 'number' && Number.isInteger(value) && value >= -bound && value < bound)
        return value;
    }
  }
  throw new VeloxError('TYPE', 'Expected ' + type + ' for ' + name);
}

interface Bound {
  expr: Expr;
  type: Primitive;
  nullable: boolean;
  metadata?: Metadata;
}

function bindFields<R extends object>(input: PlanBuilder<R>, expected: readonly QueryField[]): Bound[] {
  requireFields(
    input.names,
    expected.map((field) => field.name),
  );
  const schema = arrowSources.get(input)?.schema;
  const physical = new Map(schema?.fields.map((field) => [field.name, field]));
  return expected.map(({ name, type, nullable }) => {
    const column = col(name);
    const field = physical.get(name);
    const result: Bound = { expr: column, type: storage[type][0], nullable, metadata: field?.metadata };
    // Direct Arrow scans already enforce their physical types. Keep their vectors
    // intact, including dictionary encodings and slices.
    if (field) {
      if (field.type === 'null' && nullable) return result;
      if (typeof field.type !== 'string' || !storage[type].includes(field.type)) {
        throw new VeloxError('TYPE', 'Expected Arrow ' + storage[type].join(' or ') + ' for ' + name);
      }
      result.type = field.type;
      if (nullable || !field.nullable) return result;
    }
    // Other scans have names only. Check cells on demand so a filter or limit
    // can discard rows before evaluating expensive projected columns.
    result.expr = scalar('check_' + type, (value: unknown) => checkValue(type, value, nullable, name), {
      nullHandling: nullable ? 'propagate' : 'call',
      deterministic: true,
    })(column);
    return result;
  });
}

function predicate(name: QueryFunction, args: readonly QueryExpression[], inputs: Expr[]): Expr {
  const [first, second] = args;
  switch (name) {
    case 'and':
    case 'or':
    case 'not':
      if (args.some((arg) => arg.type !== 'bool'))
        throw new VeloxError('TYPE', name + ' expects boolean arguments');
      if (name !== 'not' && inputs.length < 2) return inputs[0] ?? lit(name === 'and');
      return call(name, ...inputs);
    case 'is_null':
    case 'is_not_null':
      return call(name, ...inputs);
    case 'equal':
    case 'not_equal':
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      if (first && second && first.type !== second.type)
        throw new VeloxError('TYPE', name + ' expects matching argument types');
      return call(name === 'equal' ? 'eq' : name === 'not_equal' ? 'neq' : name, ...inputs);
    default:
      throw new VeloxError('EXPRESSION', 'Unsupported Substrait function: ' + name);
  }
}

function expressions(fields: readonly QueryField[], columns: Bound[]) {
  const cache = new Map<QueryExpression, Bound | null>();
  function translate(expr: QueryExpression): Bound {
    if (!expr) throw new VeloxError('EXPRESSION', 'Expected a Substrait expression');
    const prior = cache.get(expr);
    if (prior === null) throw new VeloxError('EXPRESSION', 'Cyclic Substrait expression');
    if (prior) return prior;
    checkType(expr.type);
    cache.set(expr, null);
    let result: Bound;
    switch (expr.kind) {
      case 'field': {
        const { index, type } = expr;
        if (!Number.isInteger(index) || index < 0 || index >= columns.length)
          throw new VeloxError('SCHEMA', 'Unknown Substrait field index: ' + index);
        if (fields[index].type !== type)
          throw new VeloxError('TYPE', 'Conflicting type for ' + fields[index].name);
        result = columns[index];
        break;
      }
      case 'literal':
        result = {
          expr: lit(checkValue(expr.type, expr.value, true, 'literal')),
          type: storage[expr.type][0],
          nullable: expr.value === null,
        };
        break;
      case 'call': {
        if (expr.type !== 'bool' || !Array.isArray(expr.args))
          throw new VeloxError('EXPRESSION', 'Expected a boolean call with arguments');
        const args = expr.args.map(translate);
        result = {
          expr: predicate(
            expr.name,
            expr.args,
            args.map((arg) => arg.expr),
          ),
          type: 'bool',
          nullable:
            expr.name !== 'is_null' && expr.name !== 'is_not_null' && args.some((arg) => arg.nullable),
        };
        break;
      }
      default:
        throw new VeloxError('EXPRESSION', 'Unsupported Substrait expression');
    }
    cache.set(expr, result);
    return result;
  }
  return translate;
}

function sortKey(expr: Expr, direction: NamedTableQuery['orderBy'][number]['direction']): SortKey {
  switch (direction) {
    case 'ascending-null-first':
      return expr.asc('first');
    case 'ascending-null-last':
      return expr.asc('last');
    case 'descending-null-first':
      return expr.desc('first');
    case 'descending-null-last':
      return expr.desc('last');
    default:
      throw new VeloxError('INVALID_ARGUMENT', 'Unsupported Substrait order: ' + direction);
  }
}

/** Bind one compiled named table to a reusable native plan, without opening its scan. */
export function fromSubstrait<R extends object>(
  query: NamedTableQuery,
  resolveTable: (path: readonly string[], fields: NamedTableQuery['fields']) => PlanBuilder<R>,
): PlanBuilder {
  if (
    !query ||
    !Array.isArray(query.table) ||
    !query.table.length ||
    query.table.some((part) => typeof part !== 'string' || !part) ||
    !Array.isArray(query.fields) ||
    !Array.isArray(query.filters) ||
    !Array.isArray(query.projection) ||
    !Array.isArray(query.orderBy)
  ) {
    throw new VeloxError('INVALID_ARGUMENT', 'Expected a compiled Substrait named table query');
  }
  fields(query.fields.map((field) => field.name));
  fields(query.projection.map((item) => item.name));
  for (const field of query.fields) {
    checkType(field.type);
    if (typeof field.nullable !== 'boolean') throw new VeloxError('SCHEMA', 'Expected field nullability');
  }
  const { fetch } = query;
  const offset = fetch?.offset === undefined ? 0 : fetch.offset;
  if (fetch !== undefined) {
    checkInteger(fetch.count, 'Fetch count');
    checkInteger(offset, 'Fetch offset');
  }
  let plan = resolveTable(query.table, query.fields);
  if (!(plan instanceof PlanBuilder))
    throw new VeloxError('SCHEMA', 'Expected a Velox plan for ' + query.table.join('.'));
  const translate = expressions(query.fields, bindFields(plan, query.fields));
  for (const filter of query.filters) {
    if (filter.type !== 'bool') throw new VeloxError('TYPE', 'A Substrait filter must be boolean');
    plan = plan.filter(translate(filter).expr);
  }
  const order = query.orderBy.map((key) => sortKey(translate(key.expression).expr, key.direction));
  if (order.length && fetch && Number.isSafeInteger(fetch.count + offset)) {
    plan = plan.topN(fetch.count === 0 ? 0 : fetch.count + offset, order);
    if (offset) plan = plan.limit(fetch.count, offset);
  } else {
    if (order.length) plan = plan.orderBy(order);
    if (fetch) plan = plan.limit(fetch.count, offset);
  }
  const projection = query.projection.map(({ name, expression }) => ({ name, ...translate(expression) }));
  const output = plan.project(Object.fromEntries(projection.map(({ name, expr }) => [name, expr])));
  // The compiled query knows its output types even if no rows survive the filter.
  arrowSources.set(output, {
    schema: {
      fields: projection.map(({ name, type, nullable, metadata = {} }) => ({
        name,
        type,
        nullable,
        metadata,
      })),
      metadata: {},
    },
  });
  return output;
}
