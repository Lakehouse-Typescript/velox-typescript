import { VeloxError } from './errors.js';
import { fields, requireFields, type PlanNode } from './execution.js';
import { Expr } from './expression.js';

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

export function planJoin(
  left: PlanNode,
  right: PlanNode,
  keys: JoinKeys,
  options: JoinOptions,
  cross = false,
) {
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
  return { type, filter, nullsEqual, nullAware, pairs, probeKeys, buildKeys, probeOnly, rightNames, combined };
}
