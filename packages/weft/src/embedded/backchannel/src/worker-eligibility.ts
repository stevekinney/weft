import {
  WORKER_CAPABILITIES,
  type WorkerCapability,
  type WorkerSessionRecord,
} from './worker-contract-schemas.ts';
import type {
  WorkerActivityRequest,
  WorkerAuthorityCheck,
  WorkerCallerGrant,
  WorkerCandidate,
  WorkerCandidateDecision,
  WorkerCandidateIdentity,
  WorkerConnectionReference,
  WorkerConnectionState,
  WorkerEligibilitySnapshot,
  WorkerRefusal,
  WorkerRefusalOutcome,
  WorkerRefusalReason,
  WorkerSelection,
} from './worker-eligibility-types.ts';
import { readOwnActivityRequest } from './worker-request-snapshot.ts';
import {
  evaluateWorkerFreshness,
  isWorkerActivityAccepted,
  isWorkerCapabilityGranted,
} from './worker-session-checks.ts';

/**
 * Transport-independent Activity eligibility for version 1 of the Worker contract: one pure selector
 * that intersects the caller's grant, the current registration, local permission, an eligible
 * connection and the execution requirements, and the two re-checks a dispatch uses. It reads no
 * clock, store or network, performs no retry and owns no queue.
 *
 * Nothing it reads is a wire shape. A control plane builds a
 * {@link WorkerEligibilitySnapshot} from records it already holds (`WorkerSessionRecord` values that
 * went through `parseWorkerSessionRecord`) and reads it again, fresh, immediately before dispatch.
 *
 * @module worker-eligibility
 */

function sameReference(left: WorkerConnectionReference, right: WorkerConnectionReference): boolean {
  return left.scope === right.scope && left.id === right.id;
}

function refuse(outcome: WorkerRefusalOutcome, reason: WorkerRefusalReason): WorkerRefusal {
  return { outcome, reason };
}

/** Refuses when the condition holds. Every check is a pure read, so evaluating them all is safe. */
function refuseIf(
  condition: boolean,
  outcome: WorkerRefusalOutcome,
  reason: WorkerRefusalReason,
): WorkerRefusal | undefined {
  return condition ? refuse(outcome, reason) : undefined;
}

/** The first refusal in check order, or `undefined` when every check passed. */
function firstRefusal(
  ...refusals: readonly (WorkerRefusal | undefined)[]
): WorkerRefusal | undefined {
  return refusals.find((refusal) => refusal !== undefined);
}

/** Compares by UTF-16 code unit, so the order never depends on a locale. */
function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function identityOf(record: WorkerSessionRecord): WorkerCandidateIdentity {
  return {
    workerId: record.workerId,
    registrationId: record.registrationId,
    generation: record.generation,
  };
}

/**
 * Checks everything that does not depend on a Worker: the caller's grant, the request's vocabulary
 * and the state of the one connection the request names. Revocations come first, so nothing else
 * hides them. A failure here refuses every candidate, so no other connection is ever tried.
 */
function checkRequest(
  request: WorkerActivityRequest,
  snapshot: WorkerEligibilitySnapshot,
): WorkerRefusal | undefined {
  return firstRefusal(
    checkGrant(request, snapshot.grant),
    checkConnectionRevocation(request, snapshot.connections),
    checkVocabulary(request),
    checkConnectionState(request, snapshot.connections),
  );
}

/** The state of the one connection the request names, if it names one and the control plane knows it. */
function connectionState(
  request: WorkerActivityRequest,
  connections: readonly WorkerConnectionState[],
): WorkerConnectionState | undefined {
  const { connection } = request;
  if (connection === undefined) return undefined;
  return connections.find((entry) => sameReference(entry.reference, connection.reference));
}

function checkConnectionRevocation(
  request: WorkerActivityRequest,
  connections: readonly WorkerConnectionState[],
): WorkerRefusal | undefined {
  const state = connectionState(request, connections);
  return refuseIf(state?.status === 'revoked', 'revoked', 'connection_revoked');
}

/** Refuses a capability name outside the closed vocabulary instead of ignoring it. */
function checkVocabulary(request: WorkerActivityRequest): WorkerRefusal | undefined {
  const vocabulary: readonly string[] = WORKER_CAPABILITIES;
  return refuseIf(
    request.requiredCapabilities.some((name) => !vocabulary.includes(name)),
    'unavailable',
    'unknown_feature',
  );
}

/** Checks the caller's grant against the exact principal, scope, activity, capabilities, billing and connection. */
function checkGrant(
  request: WorkerActivityRequest,
  grant: WorkerCallerGrant,
): WorkerRefusal | undefined {
  const { connection, billingIntent } = request;
  const granted: readonly string[] = grant.capabilities;
  const vocabulary: readonly string[] = WORKER_CAPABILITIES;
  return firstRefusal(
    refuseIf(grant.revoked, 'revoked', 'grant_revoked'),
    refuseIf(grant.principal !== request.principal, 'revoked', 'grant_principal_mismatch'),
    refuseIf(grant.scope !== request.scope, 'revoked', 'grant_scope_mismatch'),
    refuseIf(!grant.activities.includes(request.activity), 'revoked', 'grant_activity_missing'),
    refuseIf(
      // A name outside the vocabulary cannot be granted, so it is `unknown_feature`, not missing.
      request.requiredCapabilities.some(
        (name) => vocabulary.includes(name) && !granted.includes(name),
      ),
      'revoked',
      'grant_capability_missing',
    ),
    refuseIf(
      billingIntent !== undefined && !grant.billingIntents.includes(billingIntent),
      'revoked',
      'grant_billing_missing',
    ),
    refuseIf(
      connection !== undefined &&
        !grant.connections.some((reference) => sameReference(reference, connection.reference)),
      'revoked',
      'grant_connection_missing',
    ),
  );
}

/** Checks the one connection the request names: known, not revoked, at the authorized revision, online, not exhausted. */
function checkConnectionState(
  request: WorkerActivityRequest,
  connections: readonly WorkerConnectionState[],
): WorkerRefusal | undefined {
  const { connection } = request;
  if (connection === undefined) return undefined;
  const state = connections.find((entry) => sameReference(entry.reference, connection.reference));
  return firstRefusal(
    refuseIf(state === undefined, 'unavailable', 'connection_unknown'),
    refuseIf(state?.revision !== connection.revision, 'changed', 'connection_revision_changed'),
    refuseIf(state?.status === 'offline', 'offline', 'connection_offline'),
    refuseIf(state?.status === 'exhausted', 'capacity-limited', 'connection_exhausted'),
  );
}

/**
 * Checks that the record is the scope, installation and generation the request pinned, and has not
 * been replaced. A `superseded` record was replaced by a newer generation by definition, so it
 * reports the same change as when the control plane has already pruned it.
 */
function checkIdentity(
  request: WorkerActivityRequest,
  record: WorkerSessionRecord,
): WorkerRefusal | undefined {
  return firstRefusal(
    refuseIf(record.scope !== request.scope, 'changed', 'scope_changed'),
    refuseIf(record.installationId !== request.installationId, 'changed', 'installation_changed'),
    refuseIf(record.generation !== request.expectedGeneration, 'changed', 'generation_changed'),
    refuseIf(record.lifecycle === 'superseded', 'changed', 'generation_changed'),
  );
}

/**
 * Whether the check admits new work or re-authorizes an attempt already running. A running attempt
 * holds its own slot and may finish while its Worker drains, so only admission checks those two.
 */
type Phase = 'admission' | 'running';

function checkPermission(candidate: WorkerCandidate): WorkerRefusal | undefined {
  return refuseIf(candidate.localPermission !== 'enabled', 'revoked', 'local_permission_disabled');
}

/** Checks that the Worker is not removed or, for new work, draining, and was heard from recently. */
function checkLiveness(
  record: WorkerSessionRecord,
  now: number,
  phase: Phase,
): WorkerRefusal | undefined {
  return firstRefusal(
    refuseIf(record.lifecycle === 'removed', 'unavailable', 'worker_not_active'),
    refuseIf(
      phase === 'admission' && record.lifecycle === 'draining',
      'unavailable',
      'worker_draining',
    ),
    refuseIf(evaluateWorkerFreshness(record, now) !== 'fresh', 'offline', 'heartbeat_stale'),
  );
}

/** Reports whether every required capability is both declared by the Worker and granted by the server. */
function hasEveryCapability(request: WorkerActivityRequest, record: WorkerSessionRecord): boolean {
  const declared: readonly string[] = record.claims.capabilities;
  return request.requiredCapabilities.every(
    (name) =>
      declared.includes(name) && isWorkerCapabilityGranted(record.grants, name as WorkerCapability),
  );
}

/** Checks the execution requirements against the server's accepted values: activity, runtime, capabilities, connection and capacity. */
function checkRequirements(
  request: WorkerActivityRequest,
  candidate: WorkerCandidate,
  phase: Phase,
): WorkerRefusal | undefined {
  const { record } = candidate;
  const { connection, runtimes } = request;
  return firstRefusal(
    refuseIf(
      !isWorkerActivityAccepted(record, request.activity),
      'unavailable',
      'activity_not_accepted',
    ),
    refuseIf(
      runtimes !== undefined && !runtimes.includes(record.claims.runtime.name),
      'unavailable',
      'runtime_unsupported',
    ),
    refuseIf(!hasEveryCapability(request, record), 'unavailable', 'capability_unavailable'),
    refuseIf(
      connection !== undefined &&
        !record.accepted.verifiedConnections.some((reference) =>
          sameReference(reference, connection.reference),
        ),
      'unavailable',
      'connection_not_verified',
    ),
    // Asks whether a slot is free, so a count that is not a number refuses.
    refuseIf(
      phase === 'admission' && !(candidate.inFlight < record.accepted.concurrency),
      'capacity-limited',
      'no_capacity',
    ),
  );
}

/**
 * The one reason a Worker is refused, in this order: a revoked grant or connection; for a record
 * that is not the pinned registration, any other request refusal, then `changed`; disabled local
 * permission; any other request refusal; lifecycle and heartbeat; the execution requirements.
 */
function checkCandidate(
  request: WorkerActivityRequest,
  candidate: WorkerCandidate,
  context: Readonly<{ now: number; requestRefusal: WorkerRefusal | undefined; phase: Phase }>,
): WorkerRefusal | undefined {
  const { now, requestRefusal, phase } = context;
  const identity = checkIdentity(request, candidate.record);
  // Another registration's local permission says nothing about the pinned one.
  if (identity !== undefined) return requestRefusal ?? identity;
  if (requestRefusal?.outcome === 'revoked') return requestRefusal;
  return firstRefusal(
    checkPermission(candidate),
    requestRefusal,
    checkLiveness(candidate.record, now, phase),
    checkRequirements(request, candidate, phase),
  );
}

/**
 * The order in which an outcome is reported. `changed` is last, so a record that is not the pinned
 * registration never masks the state of the one that is.
 */
const REFUSAL_PRECEDENCE: readonly WorkerRefusalOutcome[] = [
  'revoked',
  'unavailable',
  'capacity-limited',
  'offline',
  'changed',
];

/** Free slots under the server's accepted concurrency. */
function freeCapacity(candidate: WorkerCandidate): number {
  return candidate.record.accepted.concurrency - candidate.inFlight;
}

/** The refusal of a request that does not read as plain own data. */
const UNSAFE_REQUEST: WorkerRefusal = { outcome: 'unavailable', reason: 'unsafe_request' };

/** Refuses every candidate for a request nothing may be read from. */
function refuseUnsafeRequest(
  request: WorkerActivityRequest,
  snapshot: WorkerEligibilitySnapshot,
): WorkerSelection {
  const identifier: unknown = Object.getOwnPropertyDescriptor(request, 'operationId')?.value;
  const operationId = typeof identifier === 'string' ? identifier : '';
  const decisions = snapshot.candidates.map((candidate): WorkerCandidateDecision => ({
    identity: identityOf(candidate.record),
    eligible: false,
    ...UNSAFE_REQUEST,
  }));
  return { ok: false, operationId, decisions, ...UNSAFE_REQUEST };
}

/** The highest-precedence refusal, with the lowest reason of that outcome so order never matters. */
function reportedRefusal(refusals: readonly WorkerRefusal[]): WorkerRefusal | undefined {
  for (const outcome of REFUSAL_PRECEDENCE) {
    const [reason] = refusals
      .filter((refusal) => refusal.outcome === outcome)
      .map((refusal) => refusal.reason)
      .toSorted(compareText);
    if (reason !== undefined) return { outcome, reason };
  }
  return undefined;
}

/**
 * Selects the one Worker that may run the request, or refuses with the reason. Only a Worker that is
 * current, authorized and matching qualifies; among those the one with the most free capacity wins,
 * then the lowest `workerId` and `registrationId`, so the result never depends on input order.
 *
 * Authority comes from the snapshot: the caller's grant, the server's `accepted` values and the
 * connection's current state. A Worker's own claims, its queue name and any discovery response
 * confer none, and the engine kind is never read, so equivalent Weft and Temporal descriptors give
 * the same decision. When nothing qualifies, the refusal is the highest-precedence outcome among
 * the candidates (revoked, unavailable, capacity-limited, offline, then changed).
 */
export function selectWorkerCandidate(
  input: WorkerActivityRequest,
  snapshot: WorkerEligibilitySnapshot,
): WorkerSelection {
  const request = readOwnActivityRequest(input);
  if (request === undefined) return refuseUnsafeRequest(input, snapshot);
  const { operationId } = request;
  const requestRefusal = checkRequest(request, snapshot);
  const context = { now: snapshot.now, requestRefusal, phase: 'admission' } as const;
  const decisions: WorkerCandidateDecision[] = [];
  const qualified: WorkerCandidate[] = [];
  const refusals: WorkerRefusal[] = [];
  for (const candidate of snapshot.candidates) {
    const refusal = checkCandidate(request, candidate, context);
    const identity = identityOf(candidate.record);
    if (refusal === undefined) {
      qualified.push(candidate);
      decisions.push({ identity, eligible: true });
    } else {
      refusals.push(refusal);
      decisions.push({ identity, eligible: false, ...refusal });
    }
  }
  const [best] = qualified.toSorted(
    (left, right) =>
      freeCapacity(right) - freeCapacity(left) ||
      compareText(left.record.workerId, right.record.workerId) ||
      compareText(left.record.registrationId, right.record.registrationId),
  );
  if (best !== undefined) {
    return { ok: true, operationId, selected: identityOf(best.record), decisions };
  }
  const reported =
    reportedRefusal(refusals) ?? requestRefusal ?? refuse('unavailable', 'no_candidates');
  return { ok: false, operationId, decisions, ...reported };
}

function recheck(
  input: WorkerActivityRequest,
  selected: WorkerCandidateIdentity,
  snapshot: WorkerEligibilitySnapshot,
  phase: Phase,
): WorkerAuthorityCheck {
  const request = readOwnActivityRequest(input);
  if (request === undefined) return { ok: false, ...UNSAFE_REQUEST };
  const requestRefusal = checkRequest(request, snapshot);
  const candidate = snapshot.candidates.find(
    ({ record }) =>
      record.registrationId === selected.registrationId &&
      record.generation === selected.generation &&
      record.workerId === selected.workerId,
  );
  const refusal =
    candidate === undefined
      ? (requestRefusal ?? refuse('changed', 'registration_missing'))
      : checkCandidate(request, candidate, { now: snapshot.now, requestRefusal, phase });
  return refusal === undefined ? { ok: true } : { ok: false, ...refusal };
}

/**
 * Re-checks one already selected registration against a fresh snapshot, before new work starts. It
 * passes only when the same registration and generation is still present and still eligible, with
 * the same reasons the selector uses. A Worker that now qualifies but is a different registration
 * is not the one that was authorized.
 */
export function recheckWorkerCandidate(
  request: WorkerActivityRequest,
  selected: WorkerCandidateIdentity,
  snapshot: WorkerEligibilitySnapshot,
): WorkerAuthorityCheck {
  return recheck(request, selected, snapshot, 'admission');
}

/**
 * Re-checks the authority of an attempt that is already running. It applies everything
 * {@link recheckWorkerCandidate} applies except the two admission checks: the attempt already holds
 * its slot, so capacity is not asked, and a draining Worker lets in-flight work finish.
 */
export function recheckRunningWorkerCandidate(
  request: WorkerActivityRequest,
  selected: WorkerCandidateIdentity,
  snapshot: WorkerEligibilitySnapshot,
): WorkerAuthorityCheck {
  return recheck(request, selected, snapshot, 'running');
}
