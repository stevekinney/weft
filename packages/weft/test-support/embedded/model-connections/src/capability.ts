import {
  isRecord,
  looksLikeSecret,
  ownProperties,
  type ConnectionAuth,
  type ConnectionBilling,
  type ModelConnectionIssue,
} from './descriptor.ts';

/** Where a call runs, as the host confirms it: a user's own installation, a customer Worker, or SaaS. */
export type ExecutionEnvironment = 'user-installation' | 'customer-worker' | 'saas';

/** Whether a person is present for the call. */
export type WorkloadKind = 'interactive' | 'unattended';

/**
 * What one provider supports, with the source that says so. The declaration is data a host stores;
 * an empty `provenance` is missing evidence, and admission refuses it.
 */
export interface ProviderCapability {
  readonly provider: string;
  /** The title of the document or test that establishes the rest of the declaration. */
  readonly provenance: string;
  readonly deployments: readonly ExecutionEnvironment[];
  readonly workloads: readonly WorkloadKind[];
  /** Grants a principal must hold on the installation before any call. */
  readonly grants: readonly string[];
  readonly billing: readonly ConnectionBilling[];
  readonly modes: readonly ConnectionAuth[];
}

/**
 * A narrowing a principal or an installation applies to a provider. An omitted list adds no
 * restriction. A value outside the provider's own declaration is a widening, which admission
 * denies instead of clipping.
 */
export interface ProviderRestriction {
  readonly deployments?: readonly ExecutionEnvironment[];
  readonly workloads?: readonly WorkloadKind[];
  readonly billing?: readonly ConnectionBilling[];
  readonly modes?: readonly ConnectionAuth[];
}

/** The explicit choice a person made of one connection, mode and billing source, on one account. */
export interface BillingSelection {
  /** Names this authorization. A replacement selection has a new identifier. */
  readonly selectionId: string;
  readonly connectionId: string;
  readonly mode: ConnectionAuth;
  readonly billing: ConnectionBilling;
  /** The account the choice was made on; a different current account invalidates it. */
  readonly accountId: string;
  /**
   * The host's ordering of selections, assigned when the person makes the choice and never taken
   * from a caller. A failure spends every selection numbered at or below the host's generation
   * then; only a later selection is admitted again.
   */
  readonly generation: number;
}

export type ParseCapabilityResult<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly issues: readonly ModelConnectionIssue[] };

const environments: readonly string[] = ['user-installation', 'customer-worker', 'saas'];
const workloads: readonly string[] = ['interactive', 'unattended'];
const billings: readonly string[] = ['api-key', 'plan', 'platform', 'none'];
const modes: readonly string[] = ['api-key', 'plan', 'workload-identity', 'none'];

function unknownFields(
  record: Record<string, unknown>,
  known: readonly string[],
  issues: ModelConnectionIssue[],
): void {
  for (const key of Object.keys(record)) {
    if (looksLikeSecret(record[key])) {
      issues.push({ code: 'raw-secret', path: known.includes(key) ? key : '*' });
    } else if (!known.includes(key)) {
      issues.push({ code: 'unknown-field', path: '*' });
    }
  }
}

function checkText(
  record: Record<string, unknown>,
  field: string,
  issues: ModelConnectionIssue[],
): void {
  if (issues.some((issue) => issue.path === field)) return;
  const value = Object.hasOwn(record, field) ? record[field] : undefined;
  if (value === undefined) issues.push({ code: 'missing-field', path: field });
  else if (typeof value !== 'string' || value.length === 0) {
    issues.push({ code: 'invalid-value', path: field });
  }
}

function checkChoice(
  record: Record<string, unknown>,
  field: string,
  allowed: readonly string[],
  issues: ModelConnectionIssue[],
): void {
  if (issues.some((issue) => issue.path === field)) return;
  const value = Object.hasOwn(record, field) ? record[field] : undefined;
  if (value === undefined) issues.push({ code: 'missing-field', path: field });
  else if (typeof value !== 'string' || !allowed.includes(value)) {
    issues.push({ code: 'invalid-value', path: field });
  }
}

/** A list of members of `allowed`. A required list must be non-empty and free of duplicates. */
function checkList(
  record: Record<string, unknown>,
  field: string,
  allowed: readonly string[] | undefined,
  required: boolean,
  issues: ModelConnectionIssue[],
): void {
  if (issues.some((issue) => issue.path === field)) return;
  const value = Object.hasOwn(record, field) ? record[field] : undefined;
  if (value === undefined) {
    if (required) issues.push({ code: 'missing-field', path: field });
    return;
  }
  const valid =
    Array.isArray(value) &&
    (!required || value.length > 0) &&
    new Set(value).size === value.length &&
    value.every(
      (entry) =>
        typeof entry === 'string' &&
        entry.length > 0 &&
        !looksLikeSecret(entry) &&
        (allowed === undefined || allowed.includes(entry)),
    );
  if (!valid) issues.push({ code: 'invalid-value', path: field });
}

function listsRaw(record: Record<string, unknown>, issues: ModelConnectionIssue[]): void {
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (
      Array.isArray(value) &&
      value.some((entry) => looksLikeSecret(entry)) &&
      !issues.some((issue) => issue.path === key)
    ) {
      issues.push({ code: 'raw-secret', path: key });
    }
  }
}

/** Whether a mode and billing source can occur together: the descriptor's own rules. */
function contradicts(mode: unknown, billing: unknown): boolean {
  return (mode === 'none' && billing !== 'none') || (billing === 'plan' && mode !== 'plan');
}

/**
 * Parse an untrusted explicit selection. Never throws and never echoes a supplied value. A mode
 * and billing source that contradict each other are rejected as a combination.
 */
export function parseBillingSelection(raw: unknown): ParseCapabilityResult<BillingSelection> {
  if (!isRecord(raw)) return { ok: false, issues: [{ code: 'not-an-object', path: '*' }] };
  const input = ownProperties(raw);
  const issues: ModelConnectionIssue[] = [];
  unknownFields(
    input,
    ['selectionId', 'connectionId', 'mode', 'billing', 'accountId', 'generation'],
    issues,
  );
  for (const field of ['selectionId', 'connectionId', 'accountId']) checkText(input, field, issues);
  if (!issues.some((issue) => issue.path === 'generation')) {
    const generation = Object.hasOwn(input, 'generation') ? input['generation'] : undefined;
    if (generation === undefined) issues.push({ code: 'missing-field', path: 'generation' });
    else if (!Number.isSafeInteger(generation) || (generation as number) < 0) {
      issues.push({ code: 'invalid-value', path: 'generation' });
    }
  }
  checkChoice(input, 'mode', modes, issues);
  checkChoice(input, 'billing', billings, issues);
  if (issues.length === 0 && contradicts(input['mode'], input['billing'])) {
    issues.push({ code: 'contradictory-combination', path: 'billing' });
  }
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      selectionId: input['selectionId'] as string,
      connectionId: input['connectionId'] as string,
      mode: input['mode'] as ConnectionAuth,
      billing: input['billing'] as ConnectionBilling,
      accountId: input['accountId'] as string,
      generation: input['generation'] as number,
    },
  };
}

/**
 * Parse an untrusted provider declaration. Never throws and never echoes a supplied value. A
 * declaration that offers plan billing without the plan mode contradicts itself.
 */
export function parseProviderCapability(raw: unknown): ParseCapabilityResult<ProviderCapability> {
  if (!isRecord(raw)) return { ok: false, issues: [{ code: 'not-an-object', path: '*' }] };
  const input = ownProperties(raw);
  const issues: ModelConnectionIssue[] = [];
  unknownFields(
    input,
    ['provider', 'provenance', 'deployments', 'workloads', 'grants', 'billing', 'modes'],
    issues,
  );
  listsRaw(input, issues);
  checkText(input, 'provider', issues);
  checkText(input, 'provenance', issues);
  checkList(input, 'deployments', environments, true, issues);
  checkList(input, 'workloads', workloads, true, issues);
  checkList(input, 'grants', undefined, false, issues);
  checkList(input, 'billing', billings, true, issues);
  checkList(input, 'modes', modes, true, issues);
  if (issues.length === 0) {
    const billing = input['billing'] as string[];
    const offered = input['modes'] as string[];
    if (billing.includes('plan') && !offered.includes('plan')) {
      issues.push({ code: 'contradictory-combination', path: 'billing' });
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      provider: input['provider'] as string,
      provenance: input['provenance'] as string,
      deployments: input['deployments'] as ExecutionEnvironment[],
      workloads: input['workloads'] as WorkloadKind[],
      // An absent grants list and an own `grants: undefined` both mean no required grants.
      grants: input['grants'] === undefined ? [] : (input['grants'] as string[]),
      billing: input['billing'] as ConnectionBilling[],
      modes: input['modes'] as ConnectionAuth[],
    },
  };
}
