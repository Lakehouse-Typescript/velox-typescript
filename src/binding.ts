import { VeloxError } from './errors.js';
import type { Expr } from './expression.js';
import { ConstantVector, DictionaryVector, type RowIndices, type RowVector } from './vector.js';

type Read = (row: number) => unknown;

export function isRowError(error: unknown): error is VeloxError {
  return (
    error instanceof VeloxError &&
    (error.code === 'EXPRESSION' || error.code === 'ARITHMETIC' || error.code === 'TYPE')
  );
}

function memoize(read: Read): Read {
  let last = -1;
  let value: unknown;
  let failure: VeloxError | undefined;
  return (row) => {
    if (row !== last) {
      failure = undefined;
      try {
        value = read(row);
      } catch (error) {
        if (!isRowError(error)) throw error;
        failure = error;
      }
      last = row;
    }
    if (failure) throw failure;
    return value;
  };
}

// A constant input is compatible with any dictionary. Other columns can
// share a result mapping only when they use the exact same gather operation.
export type Mapping = 'constant' | RowIndices | undefined;
export interface Bound {
  read: Read;
  mapping: Mapping;
}

function sharedMapping(inputs: Bound[]): Mapping {
  let mapping: Mapping = 'constant';
  for (const input of inputs) {
    if (input.mapping === 'constant') continue;
    if (mapping !== 'constant' && mapping !== input.mapping) return undefined;
    mapping = input.mapping;
  }
  return mapping;
}

export function batchBinder(batch: RowVector) {
  const bound = new Map<Expr, Bound>();
  function bind(expr: Expr, root = false): Bound {
    const previous = bound.get(expr);
    if (previous) return previous;
    const node = expr.node;
    let result: Bound;
    if (node.kind === 'literal') result = { read: () => node.value, mapping: 'constant' };
    else if (node.kind === 'column') {
      const vector = batch.column(node.name);
      const mapping =
        vector instanceof ConstantVector
          ? 'constant'
          : vector instanceof DictionaryVector && vector.base.length < batch.length
            ? vector.indices
            : undefined;
      result = { read: (row) => vector.get(row), mapping };
    } else {
      const inputs = node.args.map((arg) => bind(arg));
      const read = node.bind(inputs.map((input) => input.read));
      result = {
        read: root ? read : memoize(read),
        mapping: node.deterministic ? sharedMapping(inputs) : undefined,
      };
    }
    bound.set(expr, result);
    return result;
  }
  return bind;
}

export function rowFailure(error: unknown, row: number): never {
  if (!isRowError(error)) throw error;
  throw new VeloxError(error.code, `${error.message} at row ${row}`, error);
}

// Write the selection directly. Encoded expressions share one result per
// physical slot, including a separate slot for null dictionary indices.
export function evaluateFilter(batch: RowVector, predicate: Expr): number[] {
  const { read, mapping } = batchBinder(batch)(predicate, true);
  const slots = mapping ? new Uint8Array(mapping === 'constant' ? 1 : mapping.sourceLength + 1) : undefined;
  const indices: number[] = [];
  let invalid = false;
  for (let row = 0; row < batch.length; row++) {
    const slot = mapping && mapping !== 'constant' ? (mapping.get(row) ?? mapping.sourceLength) : 0;
    if (slots?.[slot]) {
      if (slots[slot] === 2) indices.push(row);
      continue;
    }
    let value;
    try {
      value = read(row);
    } catch (error) {
      if (predicate.node.kind !== 'call') throw error;
      rowFailure(error, row);
    }
    if (slots) slots[slot] = value === true ? 2 : 1;
    if (value === true) indices.push(row);
    else if (value !== false && value !== null) invalid = true;
  }
  if (invalid) throw new VeloxError('TYPE', 'Filter must evaluate to a boolean');
  return indices;
}
