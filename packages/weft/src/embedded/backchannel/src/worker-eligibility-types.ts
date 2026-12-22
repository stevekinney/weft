import type { WorkerCapability, WorkerSessionRecord } from './worker-contract-schemas.ts';

/**
 * The in-process types of Worker Activity eligibility: the request, what the control plane knows and
 * the decisions. None is a wire shape, so none of it is parsed.
 *
 * @module worker-eligibility-types
 */

/** An opaque `{ scope, id }` reference to a model or harness connection. It carries no address or credential. */
export type WorkerConnectionReference = Readonly<{ scope: string; id: string }>;

/**
 * An authorized Activity request. Engine attempt details (an engine's activity or attempt number)
 * are never part of it: they travel in {@link WorkerActivityAttempt}, so a retry is the same request.
 */
export type WorkerActivityRequest = Readonly<{
  /** The logical operation, stable across engine attempts and retries. */
  operationId: string;
  /** The exact principal the work runs for. */
  principal: string;
  /** The exact deployment scope the work runs in. */
  scope: string;
  /** The installation whose live registration must run the work. */
  installationId: string;
  /** The installation generation the caller expects; a replaced registration no longer matches. */
  expectedGeneration: number;
  /** The Activity name. */
  activity: string;
  /**
   * Capability names the work needs. Names outside the closed `WORKER_CAPABILITIES` vocabulary are
   * refused as `unknown_feature` rather than ignored, so a typo never silently drops a requirement.
   */
  requiredCapabilities: readonly string[];
  /**
   * Runtime names that can run the work. Omitted means any runtime; an empty list matches none. The
   * runtime a Worker reports is a hint about execution, never an authorization.
   */
  runtimes?: readonly string[];
  /** The opaque connection the work must use and the revision the caller authorized. */
  connection?: Readonly<{ reference: WorkerConnectionReference; revision: number }>;
  /** Opaque billing intent. The grant must list it; it is never substituted. */
  billingIntent?: string;
}>;

/** Engine attempt details, kept apart from the logical request. */
export type WorkerActivityAttempt = Readonly<{
  engineActivityId: string;
  attemptNumber: number;
}>;

/** What the caller is currently allowed to do. */
export type WorkerCallerGrant = Readonly<{
  principal: string;
  scope: string;
  /** True once the caller's authority was withdrawn; the other fields then no longer matter. */
  revoked: boolean;
  activities: readonly string[];
  capabilities: readonly WorkerCapability[];
  connections: readonly WorkerConnectionReference[];
  billingIntents: readonly string[];
}>;

/** The control plane's current view of one connection. */
export type WorkerConnectionState = Readonly<{
  reference: WorkerConnectionReference;
  revision: number;
  status: 'available' | 'offline' | 'exhausted' | 'revoked';
}>;

/** One registered Worker plus the two facts the control plane owns outside the record. */
export type WorkerCandidate = Readonly<{
  /** The server's record. A selector reads `accepted`, `grants` and `lastSeenAt`, never `claims` for authority. */
  record: WorkerSessionRecord;
  /** The Worker host's local permission to run work for the installation. */
  localPermission: 'enabled' | 'disabled';
  /** Activities the control plane has dispatched to this Worker and not yet seen finish. */
  inFlight: number;
}>;

/** Everything the selector reads. It is a value, so a caller can build a fresh one before each use. */
export type WorkerEligibilitySnapshot = Readonly<{
  grant: WorkerCallerGrant;
  connections: readonly WorkerConnectionState[];
  candidates: readonly WorkerCandidate[];
  /** The control plane's clock in epoch milliseconds. */
  now: number;
}>;

/** The five separate ways a request is refused. */
export type WorkerRefusalOutcome =
  'offline' | 'unavailable' | 'changed' | 'capacity-limited' | 'revoked';

/** Stable, secret-free reasons. Each is a fixed literal: no input value is ever interpolated. */
export type WorkerRefusalReason =
  | 'unsafe_request'
  | 'unknown_feature'
  | 'grant_revoked'
  | 'grant_principal_mismatch'
  | 'grant_scope_mismatch'
  | 'grant_activity_missing'
  | 'grant_capability_missing'
  | 'grant_connection_missing'
  | 'grant_billing_missing'
  | 'connection_unknown'
  | 'connection_revoked'
  | 'connection_revision_changed'
  | 'connection_offline'
  | 'connection_exhausted'
  | 'scope_changed'
  | 'installation_changed'
  | 'generation_changed'
  | 'registration_missing'
  | 'worker_not_active'
  | 'worker_draining'
  | 'heartbeat_stale'
  | 'local_permission_disabled'
  | 'activity_not_accepted'
  | 'runtime_unsupported'
  | 'capability_unavailable'
  | 'connection_not_verified'
  | 'no_capacity'
  | 'no_candidates';

/** A refusal: the category and the stable reason. */
export type WorkerRefusal = Readonly<{
  outcome: WorkerRefusalOutcome;
  reason: WorkerRefusalReason;
}>;

/** The identity of one registration, enough to tell whether it is still the one that was selected. */
export type WorkerCandidateIdentity = Readonly<{
  workerId: string;
  registrationId: string;
  generation: number;
}>;

/** One candidate's verdict. */
export type WorkerCandidateDecision = Readonly<
  { identity: WorkerCandidateIdentity } & (
    { eligible: true } | ({ eligible: false } & WorkerRefusal)
  )
>;

/** The result of selecting among candidates. `decisions` lists every candidate considered. */
export type WorkerSelection =
  | Readonly<{
      ok: true;
      operationId: string;
      selected: WorkerCandidateIdentity;
      decisions: readonly WorkerCandidateDecision[];
    }>
  | Readonly<
      {
        ok: false;
        operationId: string;
        decisions: readonly WorkerCandidateDecision[];
      } & WorkerRefusal
    >;

/** The answer a `currentAuthority` callback gives: still allowed, or why not. */
export type WorkerAuthorityCheck = Readonly<{ ok: true }> | Readonly<{ ok: false } & WorkerRefusal>;
