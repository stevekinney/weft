import { isRecord, looksLikeSecret, ownProperties } from './descriptor.ts';

/** How reachable the provider says the account's models are. Health never lists or grants a model. */
export type HealthStatus = 'healthy' | 'degraded' | 'unavailable';

/** One model a provider offers, with the capabilities it declared. Never an authorization. */
export interface DiscoveredModel {
  readonly id: string;
  readonly capabilities: readonly string[];
}

/**
 * A quota measurement exactly as the provider supplied it. Only `remaining` is required: the unit,
 * limit, reset time, evidence source and observation time are present only when the provider
 * sent them, and nothing here is estimated.
 */
export interface QuotaMeasurement {
  readonly remaining: number;
  readonly limit?: number;
  readonly unit?: string;
  readonly resetsAt?: number;
  readonly source?: string;
  readonly observedAt?: number;
}

export interface DiscoveryResponse {
  readonly models: readonly DiscoveredModel[];
  readonly health: HealthStatus;
  /** Absent when the provider reported no quota: the balance is unknown, never unlimited. */
  readonly quota?: QuotaMeasurement;
}

export type DiscoveryIssueCode =
  | 'not-an-object'
  | 'unknown-field'
  | 'missing-field'
  | 'invalid-value'
  | 'raw-secret'
  | 'contradictory-value';

/** A rejected response yields field paths and codes, never the supplied value. */
export interface DiscoveryIssue {
  readonly code: DiscoveryIssueCode;
  readonly path: string;
}

export type ParseDiscoveryResult =
  | { readonly ok: true; readonly value: DiscoveryResponse }
  | { readonly ok: false; readonly issues: readonly DiscoveryIssue[] };

const healthStatuses: readonly string[] = ['healthy', 'degraded', 'unavailable'];
const responseFields: ReadonlySet<string> = new Set(['models', 'health', 'quota']);
const modelFields: ReadonlySet<string> = new Set(['id', 'capabilities']);
const quotaFields: ReadonlySet<string> = new Set([
  'remaining',
  'limit',
  'unit',
  'resetsAt',
  'source',
  'observedAt',
]);

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function checkKeys(
  record: Record<string, unknown>,
  known: ReadonlySet<string>,
  prefix: string,
  issues: DiscoveryIssue[],
): void {
  for (const key of Object.keys(record)) {
    if (looksLikeSecret(record[key])) issues.push({ code: 'raw-secret', path: `${prefix}*` });
    else if (!known.has(key)) issues.push({ code: 'unknown-field', path: `${prefix}*` });
  }
}

function parseModels(
  input: unknown,
  issues: DiscoveryIssue[],
): readonly DiscoveredModel[] | undefined {
  if (input === undefined) {
    issues.push({ code: 'missing-field', path: 'models' });
    return undefined;
  }
  if (!Array.isArray(input)) {
    issues.push({ code: 'invalid-value', path: 'models' });
    return undefined;
  }
  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < input.length; index += 1) {
    const path = `models[${index}]`;
    const entry: unknown = Object.hasOwn(input, index) ? input[index] : undefined;
    if (!isRecord(entry)) {
      issues.push({ code: 'not-an-object', path });
      continue;
    }
    const record = ownProperties(entry);
    checkKeys(record, modelFields, `${path}.`, issues);
    const id = record['id'];
    if (id === undefined) issues.push({ code: 'missing-field', path: `${path}.id` });
    else if (!isName(id)) issues.push({ code: 'invalid-value', path: `${path}.id` });
    else if (looksLikeSecret(id)) continue;
    else if (seen.has(id)) issues.push({ code: 'contradictory-value', path: `${path}.id` });
    else seen.add(id);
    const rawCapabilities = record['capabilities'];
    let capabilities: string[] = [];
    if (rawCapabilities !== undefined) {
      if (!Array.isArray(rawCapabilities) || !rawCapabilities.every(isName)) {
        issues.push({ code: 'invalid-value', path: `${path}.capabilities` });
      } else if (rawCapabilities.some(looksLikeSecret)) {
        issues.push({ code: 'raw-secret', path: `${path}.capabilities` });
      } else if (new Set(rawCapabilities).size !== rawCapabilities.length) {
        issues.push({ code: 'contradictory-value', path: `${path}.capabilities` });
      } else {
        capabilities = [...rawCapabilities];
      }
    }
    if (isName(id)) models.push({ id, capabilities });
  }
  return models;
}

function parseQuota(
  input: unknown,
  now: number,
  issues: DiscoveryIssue[],
): QuotaMeasurement | undefined {
  if (!isRecord(input)) {
    issues.push({ code: 'not-an-object', path: 'quota' });
    return undefined;
  }
  const record = ownProperties(input);
  checkKeys(record, quotaFields, 'quota.', issues);
  const before = issues.length;
  if (record['remaining'] === undefined) {
    issues.push({ code: 'missing-field', path: 'quota.remaining' });
  } else if (!isCount(record['remaining'])) {
    issues.push({ code: 'invalid-value', path: 'quota.remaining' });
  }
  for (const field of ['limit', 'resetsAt', 'observedAt'] as const) {
    if (record[field] !== undefined && !isCount(record[field])) {
      issues.push({ code: 'invalid-value', path: `quota.${field}` });
    }
  }
  for (const field of ['unit', 'source'] as const) {
    if (record[field] !== undefined && !isName(record[field])) {
      issues.push({ code: 'invalid-value', path: `quota.${field}` });
    }
  }
  if (issues.length > before) return undefined;
  const remaining = record['remaining'] as number;
  const limit = record['limit'] as number | undefined;
  const observedAt = record['observedAt'] as number | undefined;
  if (limit !== undefined && remaining > limit) {
    issues.push({ code: 'contradictory-value', path: 'quota.remaining' });
  }
  if (observedAt !== undefined && observedAt > now) {
    issues.push({ code: 'contradictory-value', path: 'quota.observedAt' });
  }
  if (issues.length > before) return undefined;
  return {
    remaining,
    ...(limit === undefined ? {} : { limit }),
    ...(record['unit'] === undefined ? {} : { unit: record['unit'] as string }),
    ...(record['resetsAt'] === undefined ? {} : { resetsAt: record['resetsAt'] as number }),
    ...(record['source'] === undefined ? {} : { source: record['source'] as string }),
    ...(observedAt === undefined ? {} : { observedAt }),
  };
}

/**
 * Parse a provider's raw discovery answer. Never throws and never echoes a supplied value. A
 * truncated answer (missing `models` or `health`, a cut-off entry), an unknown field such as an
 * `unlimited` flag or a dollar estimate, a duplicated model, a limit below the remaining balance
 * and an observation later than `now` are all rejected. A missing `quota` means unknown.
 */
export function parseDiscoveryResponse(input: unknown, now: number): ParseDiscoveryResult {
  if (!isRecord(input)) return { ok: false, issues: [{ code: 'not-an-object', path: '*' }] };
  const record = ownProperties(input);
  const issues: DiscoveryIssue[] = [];
  checkKeys(record, responseFields, '', issues);
  const models = parseModels(record['models'], issues);
  const health = record['health'];
  if (health === undefined) issues.push({ code: 'missing-field', path: 'health' });
  else if (typeof health !== 'string' || !healthStatuses.includes(health)) {
    issues.push({ code: 'invalid-value', path: 'health' });
  }
  const quota =
    record['quota'] === undefined ? undefined : parseQuota(record['quota'], now, issues);
  if (issues.length > 0 || models === undefined) return { ok: false, issues };
  return {
    ok: true,
    value: {
      models,
      health: health as HealthStatus,
      ...(quota === undefined ? {} : { quota }),
    },
  };
}
