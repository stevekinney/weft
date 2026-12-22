/**
 * The stable, sanitized codes a provider failure maps to. A code says what the host must do next,
 * never what the provider said: a thrown message can carry a credential, so no code carries one.
 */
export type ProviderFailureCode =
  | 'reauthorize'
  | 'runtime-unavailable'
  | 'account-changed'
  | 'operation-denied'
  | 'quota-exhausted'
  | 'transient'
  | 'uncertain-completion';

const failureCodes: readonly string[] = [
  'reauthorize',
  'runtime-unavailable',
  'account-changed',
  'operation-denied',
  'quota-exhausted',
  'transient',
  'uncertain-completion',
];

/** Whether a value is one of the stable failure codes. */
export function isProviderFailureCode(value: unknown): value is ProviderFailureCode {
  return typeof value === 'string' && failureCodes.includes(value);
}

/** What a provider adapter throws from a dispatched call. Its message is the code and nothing else. */
export class ProviderFailure extends Error {
  readonly code: ProviderFailureCode;

  constructor(code: ProviderFailureCode) {
    super(code);
    this.name = 'ProviderFailure';
    this.code = code;
  }
}

/**
 * Map anything a dispatched call threw to a stable code. An error that names no known code is an
 * uncertain completion: the request may have reached the provider, so it fails closed, and the
 * thrown message is never read.
 */
export function classifyProviderFailure(error: unknown): ProviderFailureCode {
  if (error instanceof ProviderFailure) return error.code;
  if (typeof error === 'object' && error !== null && Object.hasOwn(error, 'code')) {
    const code: unknown = Reflect.get(error, 'code');
    if (isProviderFailureCode(code)) return code;
  }
  return 'uncertain-completion';
}
