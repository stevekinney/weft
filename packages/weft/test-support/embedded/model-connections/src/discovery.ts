import type { ModelConnection } from './descriptor.ts';
import {
  parseDiscoveryResponse,
  type DiscoveredModel,
  type DiscoveryIssue,
  type HealthStatus,
  type QuotaMeasurement,
} from './discovery-parser.ts';
import { classifyProviderFailure } from './provider-failure.ts';
import {
  judge,
  type AuthoritySnapshot,
  type RefusalReason,
  type ResolutionRequest,
} from './resolver.ts';

/** The injected time source. Every freshness decision reads it and nothing else. */
export interface DiscoveryClock {
  now(): number;
}

/**
 * Why a discovery did not produce fresh rows. Each code says what the host must do next:
 * `reauthorize` (the credential expired or was revoked), `signed-out`, `unreachable`,
 * `quota-exhausted`, `deployment-unavailable`, `malformed-response`, `scope-changed` (the account,
 * revision, runtime version, billing source or the host's authorization epoch changed mid-read),
 * `authority-unavailable` and `refused` (the host's authority denied the read; `reason` says which
 * check).
 */
export type DiscoveryFailureCode =
  | 'reauthorize'
  | 'signed-out'
  | 'unreachable'
  | 'quota-exhausted'
  | 'deployment-unavailable'
  | 'malformed-response'
  | 'scope-changed'
  | 'authority-unavailable'
  | 'refused';

/**
 * The codes a provider may throw. The rest (`malformed-response`, `scope-changed`,
 * `authority-unavailable`, `refused`) are decided here from the provider's answer and the host's
 * authority, so a provider cannot forge one.
 */
export type DiscoveryProviderFailureCode =
  'reauthorize' | 'signed-out' | 'unreachable' | 'quota-exhausted' | 'deployment-unavailable';

const providerFailureCodes: readonly string[] = [
  'reauthorize',
  'signed-out',
  'unreachable',
  'quota-exhausted',
  'deployment-unavailable',
];

/** What a discovery provider throws. Its message is the code and nothing else. */
export class DiscoveryFailure extends Error {
  readonly code: DiscoveryProviderFailureCode;

  constructor(code: DiscoveryProviderFailureCode) {
    super(code);
    this.name = 'DiscoveryFailure';
    this.code = code;
  }
}

/** Map anything a provider threw to a code. An unrecognized throw is `unreachable`; its message is never read. */
export function classifyDiscoveryFailure(error: unknown): DiscoveryProviderFailureCode {
  if (error instanceof DiscoveryFailure) return error.code;
  if (typeof error === 'object' && error !== null && Object.hasOwn(error, 'code')) {
    const code: unknown = Reflect.get(error, 'code');
    if (typeof code === 'string' && providerFailureCodes.includes(code)) {
      return code as DiscoveryProviderFailureCode;
    }
  }
  switch (classifyProviderFailure(error)) {
    case 'reauthorize':
    case 'operation-denied':
    case 'account-changed':
      return 'reauthorize';
    case 'runtime-unavailable':
      return 'deployment-unavailable';
    case 'quota-exhausted':
      return 'quota-exhausted';
    default:
      return 'unreachable';
  }
}

/** The host's current view of the account behind a connection, on top of resolver authority. */
export interface DiscoverySnapshot extends AuthoritySnapshot {
  /** The provider account the connection is bound to now. */
  readonly accountId: string;
  /** Whether the account is signed in now. Only the host knows. */
  readonly signedIn: boolean;
  /**
   * The host's authorization epoch for this principal, workspace and connection. The host advances
   * it on every sign-out, sign-in, revoke, replace and disconnect, so any change that must void
   * an answer already requested changes it. Discovery compares it at the start and at the
   * completion of a read and never serves or publishes rows fetched under another epoch.
   */
  readonly epoch: string;
  /** Whether the connection's deployment is reachable now. */
  readonly deploymentAvailable: boolean;
  /** The runtime version the models depend on, when one applies. */
  readonly runtimeVersion?: string;
}

/** Read-only host authority, consulted fresh at the start and again at the completion of every read. */
export interface DiscoveryAuthority {
  lookup(request: ResolutionRequest, connectionId: string): Promise<DiscoverySnapshot | null>;
}

/** What a provider is asked. The injected provider owns authentication; no credential passes here. */
export interface DiscoveryProviderRequest {
  readonly connection: ModelConnection;
  readonly request: ResolutionRequest;
  readonly accountId: string;
  readonly runtimeVersion?: string;
}

/** The provider-independent port. Return the raw answer; it is parsed and rejected when malformed. */
export interface ModelDiscoveryProvider {
  discover(request: DiscoveryProviderRequest): Promise<unknown>;
}

/** The part of the host scope an entry belongs to; a disconnect removes every entry of one scope. */
export interface DiscoveryScope {
  readonly workspace: string;
  readonly principal: string;
  readonly connectionId: string;
}

/** What the cache stores: one parsed provider answer and when it arrived. Never a credential. */
export interface DiscoveryCacheEntry {
  readonly scope: DiscoveryScope;
  /** The host's authorization epoch the answer was fetched under. */
  readonly epoch: string;
  /** When the provider request began, by the injected clock. A newer start is never overwritten by an older one. */
  readonly startedAt: number;
  readonly fetchedAt: number;
  readonly models: readonly DiscoveredModel[];
  readonly health: HealthStatus;
  readonly quota?: QuotaMeasurement;
}

/** The injected cache. It is synchronous so a purge cannot interleave with a publish. */
export interface DiscoveryCache {
  get(key: string): DiscoveryCacheEntry | undefined;
  set(key: string, entry: DiscoveryCacheEntry): void;
  delete(key: string): void;
  /** A snapshot: deleting while looping over it is safe. */
  entries(): readonly (readonly [string, DiscoveryCacheEntry])[];
}

/** An in-memory cache for a host that has no shared store. */
export function createMemoryDiscoveryCache(): DiscoveryCache {
  const store = new Map<string, DiscoveryCacheEntry>();
  return {
    get: (key) => store.get(key),
    set: (key, entry) => void store.set(key, entry),
    delete: (key) => void store.delete(key),
    entries: () => [...store.entries()],
  };
}

interface QuotaEvidence {
  readonly limit?: number;
  readonly unit?: string;
  readonly resetsAt?: number;
  readonly source?: string;
  readonly observedAt?: number;
}

/**
 * A quota reading, four distinct states. `unknown`: the provider reported nothing, so there is no
 * balance, no limit and no estimate. `measured-zero`: a supplied measurement of zero. `measured`:
 * a supplied positive measurement. `stale`: a measurement that is too old, or whose reset time has
 * passed, kept only as `lastRemaining`. Optional fields appear only when the provider supplied them.
 */
export type QuotaReading =
  | { readonly state: 'unknown' }
  | ({ readonly state: 'measured'; readonly remaining: number } & QuotaEvidence)
  | ({ readonly state: 'measured-zero'; readonly remaining: 0 } & QuotaEvidence)
  | ({ readonly state: 'stale'; readonly lastRemaining: number } & QuotaEvidence);

/**
 * One discovery answer. `models` lists model IDs and capabilities and `health` reports
 * reachability, separately. A catalog is information about an account, never authorization: a
 * `stale` catalog is always `available: false`.
 */
export interface ModelCatalog {
  readonly status: 'fresh' | 'stale';
  readonly available: boolean;
  readonly models: readonly DiscoveredModel[];
  readonly health: { readonly status: HealthStatus; readonly observedAt: number };
  readonly quota: QuotaReading;
  readonly fetchedAt: number;
}

export type DiscoveryResult =
  | { readonly ok: true; readonly catalog: ModelCatalog }
  | {
      readonly ok: false;
      readonly failure: DiscoveryFailureCode;
      /** Which authority check refused, when `failure` is `refused`. */
      readonly reason?: RefusalReason;
      /** Prior rows after a transient failure, explicitly stale and unavailable. Never after a refusal. */
      readonly stale?: ModelCatalog;
      /** The provider's answer was malformed: where, never what. */
      readonly issues?: readonly DiscoveryIssue[];
    };

export interface ModelDiscoveryOptions {
  readonly authority: DiscoveryAuthority;
  readonly provider: ModelDiscoveryProvider;
  readonly cache: DiscoveryCache;
  readonly clock: DiscoveryClock;
  /** How long a fetched catalog is served without asking the provider again. */
  readonly freshForMilliseconds: number;
  /** How old a quota measurement may be before it reads as `stale`. */
  readonly quotaStaleAfterMilliseconds: number;
}

export interface ModelDiscovery {
  /**
   * Discover the models, health and quota of the account behind a connection. Authority is read
   * fresh before the read and again when it completes; the revision, account, runtime version and
   * billing source must be the same at both ends, or nothing is published.
   */
  read(connection: ModelConnection, request: ResolutionRequest): Promise<DiscoveryResult>;
  /** Drop every cached row of one scope and void its in-flight reads, as on a disconnect. */
  invalidate(scope: DiscoveryScope): void;
}

interface ResolvedScope {
  readonly key: string;
  readonly scope: DiscoveryScope;
  readonly connection: ModelConnection;
  readonly snapshot: DiscoverySnapshot;
}

type FlightOutcome =
  | { readonly ok: true; readonly entry: DiscoveryCacheEntry }
  | {
      readonly ok: false;
      readonly failure: DiscoveryFailureCode;
      readonly issues?: readonly DiscoveryIssue[];
    };

interface Flight {
  readonly scope: DiscoveryScope;
  promise: Promise<FlightOutcome>;
}

/** Failures after which the account's access is gone: its cached rows are removed, not kept as stale. */
const purgingFailures: ReadonlySet<DiscoveryFailureCode> = new Set(['reauthorize', 'signed-out']);

/** Refusals that mean the host no longer lets the principal use the connection. */
const withdrawnAccess: ReadonlySet<RefusalReason> = new Set([
  'unknown-connection',
  'not-a-member',
  'not-granted',
]);

function sameScope(left: DiscoveryScope, right: DiscoveryScope): boolean {
  return (
    left.workspace === right.workspace &&
    left.principal === right.principal &&
    left.connectionId === right.connectionId
  );
}

/**
 * The cache key: every part that makes two answers different. Identical model names under another
 * owner, account, revision, runtime version or billing source never share an entry.
 */
function cacheKey(
  scope: DiscoveryScope,
  connection: ModelConnection,
  snapshot: DiscoverySnapshot,
): string {
  return JSON.stringify([
    scope.workspace,
    scope.principal,
    scope.connectionId,
    snapshot.epoch,
    connection.owner,
    connection.ownerId,
    snapshot.accountId,
    connection.revision,
    snapshot.runtimeVersion ?? null,
    connection.billing,
  ]);
}

function evidence(measurement: QuotaMeasurement): QuotaEvidence {
  return {
    ...(measurement.limit === undefined ? {} : { limit: measurement.limit }),
    ...(measurement.unit === undefined ? {} : { unit: measurement.unit }),
    ...(measurement.resetsAt === undefined ? {} : { resetsAt: measurement.resetsAt }),
    ...(measurement.source === undefined ? {} : { source: measurement.source }),
    ...(measurement.observedAt === undefined ? {} : { observedAt: measurement.observedAt }),
  };
}

function readQuota(
  entry: DiscoveryCacheEntry,
  now: number,
  staleAfter: number,
  forceStale: boolean,
): QuotaReading {
  const measurement = entry.quota;
  if (measurement === undefined) return { state: 'unknown' };
  const observed = measurement.observedAt ?? entry.fetchedAt;
  const outdated =
    now - observed > staleAfter ||
    (measurement.resetsAt !== undefined && measurement.resetsAt <= now);
  if (forceStale || outdated) {
    return { state: 'stale', lastRemaining: measurement.remaining, ...evidence(measurement) };
  }
  if (measurement.remaining === 0) {
    return { state: 'measured-zero', remaining: 0, ...evidence(measurement) };
  }
  return { state: 'measured', remaining: measurement.remaining, ...evidence(measurement) };
}

/**
 * Create the discovery. It owns no provider, account or cache of its own: all are injected, and
 * nothing is read from the environment. Two readers of one scope and key share a single provider
 * request, but each reader checks authority again on its own completion before it publishes
 * anything, so a revocation, replacement or sign-out that lands mid-read discards the old answer.
 */
export function createModelDiscovery(options: ModelDiscoveryOptions): ModelDiscovery {
  const { authority, provider, cache, clock, freshForMilliseconds, quotaStaleAfterMilliseconds } =
    options;
  const flights = new Map<string, Flight>();

  /**
   * Remove the scope's cached rows (except `keep`), as hygiene for the shared cache. Correctness
   * never depends on it: the host's authorization epoch is part of every key, so a read never
   * serves or publishes rows fetched under another epoch, whichever instance purged.
   */
  function purgeScope(scope: DiscoveryScope, keep?: string): void {
    if (keep === undefined) {
      // A request already in flight began before this void: a later reader here need not join it.
      for (const [flightKey, flight] of flights.entries()) {
        if (sameScope(flight.scope, scope)) flights.delete(flightKey);
      }
    }
    for (const [key, entry] of cache.entries()) {
      if (key !== keep && sameScope(entry.scope, scope)) cache.delete(key);
    }
  }

  function catalogOf(entry: DiscoveryCacheEntry, stale: boolean): ModelCatalog {
    const now = clock.now();
    return {
      status: stale ? 'stale' : 'fresh',
      available: !stale && entry.health !== 'unavailable',
      models: entry.models.map((model) => ({
        id: model.id,
        capabilities: [...model.capabilities],
      })),
      health: { status: stale ? 'unavailable' : entry.health, observedAt: entry.fetchedAt },
      quota: readQuota(entry, now, quotaStaleAfterMilliseconds, stale),
      fetchedAt: entry.fetchedAt,
    };
  }

  /** A fresh, authoritative judgement. On a refusal the scope's cached rows are gone before this returns. */
  async function resolveScope(
    supplied: ModelConnection,
    request: ResolutionRequest,
  ): Promise<{ readonly ok: true; readonly resolved: ResolvedScope } | DiscoveryResult> {
    const scope: DiscoveryScope = {
      workspace: request.workspace,
      principal: request.principal,
      connectionId: supplied.id,
    };
    let snapshot: DiscoverySnapshot | null;
    try {
      snapshot = await authority.lookup(request, supplied.id);
    } catch {
      return { ok: false, failure: 'authority-unavailable' };
    }
    const decision = judge(supplied, request, snapshot);
    if ('refusal' in decision) {
      // Only a refusal that says the host withdrew access removes rows. A caller's wrong claim
      // (a stale revision, a mismatched descriptor, a wrong workspace or deployment) is refused
      // alone and must not void another reader's correct read of the same scope.
      if (withdrawnAccess.has(decision.refusal)) purgeScope(scope);
      return { ok: false, failure: 'refused', reason: decision.refusal };
    }
    if (
      snapshot === null ||
      typeof snapshot.accountId !== 'string' ||
      snapshot.accountId === '' ||
      typeof snapshot.epoch !== 'string' ||
      snapshot.epoch === ''
    ) {
      return { ok: false, failure: 'authority-unavailable' };
    }
    if (!snapshot.signedIn) {
      purgeScope(scope);
      return { ok: false, failure: 'signed-out' };
    }
    const key = cacheKey(scope, decision.canonical, snapshot);
    // A replacement, a new revision or a new runtime or billing source retires every older entry.
    purgeScope(scope, key);
    return { ok: true, resolved: { key, scope, connection: decision.canonical, snapshot } };
  }

  function startFlight(key: string, resolved: ResolvedScope, request: ResolutionRequest): Flight {
    const flight: Flight = {
      scope: resolved.scope,
      promise: Promise.resolve({ ok: false, failure: 'unreachable' }),
    };
    const startedAt = clock.now();
    flight.promise = (async (): Promise<FlightOutcome> => {
      try {
        const raw = await provider.discover({
          connection: resolved.connection,
          request,
          accountId: resolved.snapshot.accountId,
          ...(resolved.snapshot.runtimeVersion === undefined
            ? {}
            : { runtimeVersion: resolved.snapshot.runtimeVersion }),
        });
        const fetchedAt = clock.now();
        const parsed = parseDiscoveryResponse(raw, fetchedAt);
        if (!parsed.ok) return { ok: false, failure: 'malformed-response', issues: parsed.issues };
        const { models, health, quota } = parsed.value;
        return {
          ok: true,
          entry: {
            scope: resolved.scope,
            epoch: resolved.snapshot.epoch,
            startedAt,
            fetchedAt,
            models,
            health,
            ...(quota === undefined ? {} : { quota }),
          },
        };
      } catch (error) {
        return { ok: false, failure: classifyDiscoveryFailure(error) };
      } finally {
        if (flights.get(key) === flight) flights.delete(key);
      }
    })();
    flights.set(key, flight);
    return flight;
  }

  /** An entry only counts when it was fetched under the host's current epoch. */
  function sameEpoch(
    entry: DiscoveryCacheEntry | undefined,
    resolved: ResolvedScope,
  ): DiscoveryCacheEntry | undefined {
    return entry !== undefined && entry.epoch === resolved.snapshot.epoch ? entry : undefined;
  }

  function failureResult(
    resolved: ResolvedScope,
    outcome: Extract<FlightOutcome, { ok: false }>,
  ): DiscoveryResult {
    if (purgingFailures.has(outcome.failure)) {
      purgeScope(resolved.scope);
      return { ok: false, failure: outcome.failure };
    }
    const prior = sameEpoch(cache.get(resolved.key), resolved);
    return {
      ok: false,
      failure: outcome.failure,
      ...(prior === undefined ? {} : { stale: catalogOf(prior, true) }),
      ...(outcome.issues === undefined ? {} : { issues: outcome.issues }),
    };
  }

  return {
    invalidate(scopeInput) {
      const scope: DiscoveryScope = { ...scopeInput };
      purgeScope(scope);
    },

    async read(connectionInput, requestInput) {
      // Snapshot both inputs before the first await: the caller may mutate them mid-read.
      const supplied: ModelConnection = Object.freeze({ ...connectionInput });
      const request: ResolutionRequest = Object.freeze({ ...requestInput });
      const first = await resolveScope(supplied, request);
      if (!('resolved' in first)) return first;
      const { key, snapshot } = first.resolved;

      if (!snapshot.deploymentAvailable) {
        return failureResult(first.resolved, { ok: false, failure: 'deployment-unavailable' });
      }
      const cached = sameEpoch(cache.get(key), first.resolved);
      if (cached !== undefined && clock.now() - cached.fetchedAt < freshForMilliseconds) {
        return { ok: true, catalog: catalogOf(cached, false) };
      }

      const flight = flights.get(key) ?? startFlight(key, first.resolved, request);
      const outcome = await flight.promise;

      // The completion check: authority again, with nothing trusted from before the await.
      const second = await resolveScope(supplied, request);
      if (!('resolved' in second)) return second;
      if (second.resolved.key !== key) return { ok: false, failure: 'scope-changed' };
      if (!second.resolved.snapshot.deploymentAvailable) {
        return failureResult(second.resolved, { ok: false, failure: 'deployment-unavailable' });
      }
      if (!outcome.ok) return failureResult(second.resolved, outcome);
      // The key carries the host's epoch, so reaching here means it is the epoch the read began under.
      // Fence the publish: a request that started later is newer whichever finished first, and
      // the cache may be shared, so an older completion never overwrites a newer entry.
      const newer = sameEpoch(cache.get(key), second.resolved);
      if (newer !== undefined && newer.startedAt > outcome.entry.startedAt) {
        return { ok: true, catalog: catalogOf(newer, false) };
      }
      cache.set(key, outcome.entry);
      return { ok: true, catalog: catalogOf(outcome.entry, false) };
    },
  };
}
