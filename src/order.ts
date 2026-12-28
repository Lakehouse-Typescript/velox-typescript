import { col, Expr } from './expression.js';
import { VeloxError } from './errors.js';
import { compareValues } from './keys.js';
import type { RowVector } from './vector.js';

export interface SortKey {
  readonly expr: Expr;
  readonly direction: 'asc' | 'desc';
  readonly nulls: 'first' | 'last';
}

export function normalizeOrder(keys: readonly (string | SortKey)[]): SortKey[] {
  return keys.map((key) => {
    if (typeof key === 'string') return col(key).asc();
    if (
      !(key?.expr instanceof Expr) ||
      !['asc', 'desc'].includes(key.direction) ||
      !['first', 'last'].includes(key.nulls)
    )
      throw new VeloxError('INVALID_ARGUMENT', 'Expected a column name or a sort expression');
    return Object.freeze({ ...key });
  });
}

export function compareKey(a: unknown, b: unknown, key: SortKey): number {
  if (a == null || b == null)
    return (Number(a == null) - Number(b == null)) * (key.nulls === 'first' ? -1 : 1);
  return compareValues(a, b) * (key.direction === 'asc' ? 1 : -1);
}

export function rowComparator(batch: RowVector, keys: readonly SortKey[]): (a: number, b: number) => number {
  const columns = keys.map((key) => key.expr.evaluate(batch));
  return (a, b) => {
    for (let i = 0; i < keys.length; i++) {
      const result = compareKey(columns[i].get(a), columns[i].get(b), keys[i]);
      if (result) return result;
    }
    return 0;
  };
}
