export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'SCHEMA'
  | 'TYPE'
  | 'BOUNDS'
  | 'EXPRESSION'
  | 'ARITHMETIC'
  | 'IO'
  | 'CANCELLED'
  | 'RESOURCE_LIMIT'
  | 'EXECUTION';

export class VeloxError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'VeloxError';
    this.code = code;
  }
}

export function checkInteger(value: number, name: string, minimum = 0): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new VeloxError('INVALID_ARGUMENT', `${name} must be a safe integer >= ${minimum}`);
  }
}

export function isVeloxError<Value extends VeloxError['code']>(
  error: unknown, code: Value, ...others: Value[]
): error is VeloxError & { readonly code: Value };
export function isVeloxError(error: unknown, ...codes: VeloxError['code'][]): error is VeloxError;
export function isVeloxError(error: unknown, ...codes: VeloxError['code'][]): error is VeloxError {
  return error instanceof VeloxError &&
    (codes.length === 0 || codes.includes(error.code));
}
