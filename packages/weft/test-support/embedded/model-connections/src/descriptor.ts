/** Who owns a connection: one user, one organization, or the installation of a workspace. */
export type ConnectionOwner = 'user' | 'organization' | 'installation';

/** Where the model call executes. */
export type ConnectionRuntime = 'local' | 'hosted' | 'customer-managed';

/** How the host proves itself to the provider. `none` means the connection needs no credential. */
export type ConnectionAuth = 'api-key' | 'plan' | 'workload-identity' | 'none';

/** Who pays for the usage. */
export type ConnectionBilling = 'api-key' | 'plan' | 'platform' | 'none';

/** What the connection is for. */
export type ConnectionPurpose = 'model-inference' | 'agent-harness';

/**
 * A public, credential-free description of one model connection. The optional `reference` is an
 * opaque name the host's credential reader understands; it is never a credential.
 */
export interface ModelConnection {
  readonly version: 1;
  readonly id: string;
  /** The workspace the connection belongs to. */
  readonly workspace: string;
  readonly owner: ConnectionOwner;
  /** The principal, organization or workspace the `owner` kind names. */
  readonly ownerId: string;
  /** The deployment the connection may be used from. */
  readonly audience: string;
  readonly runtime: ConnectionRuntime;
  readonly auth: ConnectionAuth;
  readonly billing: ConnectionBilling;
  readonly purpose: ConnectionPurpose;
  readonly reference?: string;
  /** Increases whenever the host changes the connection; compared on every resolution. */
  readonly revision: number;
}

/** The reason a descriptor was rejected. Issues carry a field path and a code, never a value. */
export type ModelConnectionIssueCode =
  | 'not-an-object'
  | 'unknown-version'
  | 'unknown-field'
  | 'missing-field'
  | 'invalid-value'
  | 'raw-secret'
  | 'contradictory-combination';

export interface ModelConnectionIssue {
  readonly code: ModelConnectionIssueCode;
  /** The field name, or `*` for a field the descriptor does not define. */
  readonly path: string;
}

export type ParseModelConnectionResult =
  | { readonly ok: true; readonly value: ModelConnection }
  | { readonly ok: false; readonly issues: readonly ModelConnectionIssue[] };

const owners: readonly string[] = ['user', 'organization', 'installation'];
const runtimes: readonly string[] = ['local', 'hosted', 'customer-managed'];
const authentications: readonly string[] = ['api-key', 'plan', 'workload-identity', 'none'];
const billings: readonly string[] = ['api-key', 'plan', 'platform', 'none'];
const purposes: readonly string[] = ['model-inference', 'agent-harness'];
const textFields = ['id', 'workspace', 'ownerId', 'audience'] as const;
/** A field name of the descriptor. */
export type ModelConnectionField = keyof ModelConnection;

/**
 * Every descriptor field, in one list. The parser's unknown-field check and the resolver's
 * comparison with the host's canonical descriptor both read it. Leaving a field out of the list
 * is a compile error.
 */
export const modelConnectionFields = [
  'version',
  'id',
  'workspace',
  'owner',
  'ownerId',
  'audience',
  'runtime',
  'auth',
  'billing',
  'purpose',
  'reference',
  'revision',
] as const satisfies readonly ModelConnectionField[];

const everyFieldListed: Exclude<
  ModelConnectionField,
  (typeof modelConnectionFields)[number]
> extends never
  ? true
  : never = true;
void everyFieldListed;

const knownFields: ReadonlySet<string> = new Set(modelConnectionFields);

const rawSecretPattern = /^\s*(sk-|bearer\s)/i;

/** Whether text looks like a raw credential instead of an identifier. */
export function looksLikeSecret(value: unknown): boolean {
  return typeof value === 'string' && rawSecretPattern.test(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A prototype-free copy of a record's own enumerable properties, read once. A parser reads only
 * this copy, so an inherited value can never reach a parsed result.
 */
export function ownProperties(record: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(record)) copy[key] = record[key];
  return copy;
}

function checkCombination(
  runtime: unknown,
  auth: unknown,
  billing: unknown,
  issues: ModelConnectionIssue[],
): void {
  const contradictory =
    (billing === 'platform' && runtime === 'local') ||
    (auth === 'none' && billing !== 'none') ||
    (billing === 'plan' && auth !== 'plan');
  if (contradictory) issues.push({ code: 'contradictory-combination', path: 'billing' });
}

/**
 * Parse untrusted input into a descriptor. Never throws and never echoes a supplied value: a
 * rejected input yields only field names and codes.
 */
export function parseModelConnection(input: unknown): ParseModelConnectionResult {
  if (!isRecord(input)) return { ok: false, issues: [{ code: 'not-an-object', path: '*' }] };
  const record = ownProperties(input);
  if (!Object.hasOwn(record, 'version') || record['version'] !== 1) {
    return { ok: false, issues: [{ code: 'unknown-version', path: 'version' }] };
  }
  const issues: ModelConnectionIssue[] = [];
  for (const key of Object.keys(record)) {
    const path = knownFields.has(key) ? key : '*';
    if (looksLikeSecret(record[key])) issues.push({ code: 'raw-secret', path });
    else if (!knownFields.has(key)) issues.push({ code: 'unknown-field', path });
  }
  const secretPaths = new Set(issues.map((issue) => issue.path));
  const check = (field: string, valid: boolean, required = true): void => {
    if (secretPaths.has(field)) return;
    if (!Object.hasOwn(record, field) || record[field] === undefined) {
      if (required) issues.push({ code: 'missing-field', path: field });
    } else if (!valid) {
      issues.push({ code: 'invalid-value', path: field });
    }
  };
  for (const field of textFields) {
    const value = record[field];
    check(field, typeof value === 'string' && value.length > 0);
  }
  const member = (list: readonly string[], value: unknown): boolean =>
    typeof value === 'string' && list.includes(value);
  check('owner', member(owners, record['owner']));
  check('runtime', member(runtimes, record['runtime']));
  check('auth', member(authentications, record['auth']));
  check('billing', member(billings, record['billing']));
  check('purpose', member(purposes, record['purpose']));
  check(
    'reference',
    typeof record['reference'] === 'string' && record['reference'].length > 0,
    false,
  );
  check(
    'revision',
    Number.isSafeInteger(record['revision']) && (record['revision'] as number) >= 0,
  );
  if (issues.length === 0) {
    checkCombination(record['runtime'], record['auth'], record['billing'], issues);
  }
  if (issues.length > 0) return { ok: false, issues };
  const value: ModelConnection = {
    version: 1,
    id: record['id'] as string,
    workspace: record['workspace'] as string,
    owner: record['owner'] as ConnectionOwner,
    ownerId: record['ownerId'] as string,
    audience: record['audience'] as string,
    runtime: record['runtime'] as ConnectionRuntime,
    auth: record['auth'] as ConnectionAuth,
    billing: record['billing'] as ConnectionBilling,
    purpose: record['purpose'] as ConnectionPurpose,
    revision: record['revision'] as number,
    ...(typeof record['reference'] === 'string' ? { reference: record['reference'] } : {}),
  };
  return { ok: true, value };
}

/** A JSON-safe copy of a descriptor, ready for storage or the wire. */
export function serializeModelConnection(connection: ModelConnection): Record<string, unknown> {
  return { ...connection };
}
