import type {
  WorkerCapability,
  WorkerCapabilityGrant,
  WorkerSessionRecord,
} from './worker-contract-schemas.ts';

/**
 * Pure reads of one session record that both the contract entry and the eligibility selector use.
 * They live in their own file so the two never import each other.
 *
 * @module worker-session-checks
 */

/**
 * Reports whether the control plane accepted an activity for a Worker. A scheduler asks this, not
 * the Worker's claims: a claimed activity the server did not accept is not routable.
 */
export function isWorkerActivityAccepted(record: WorkerSessionRecord, name: string): boolean {
  return record.accepted.activities.includes(name);
}

/**
 * Reports a positive grant. A capability the Worker declared, one with no decision, or a denied
 * one is not granted: only an explicit `granted` decision from the control plane counts.
 */
export function isWorkerCapabilityGranted(
  grants: readonly WorkerCapabilityGrant[],
  capability: WorkerCapability,
): boolean {
  return grants.some((grant) => grant.capability === capability && grant.decision === 'granted');
}

/** How recently the control plane heard from a Worker. */
export type WorkerFreshness = 'fresh' | 'stale' | 'unavailable';

/**
 * Classifies a record by the server's `lastSeenAt`. Within one freshness window it is `fresh`,
 * within three it is `stale`, and beyond that, or once superseded or removed, it is `unavailable`.
 * A record with no heartbeat yet is measured from its last-seen time, which starts at registration.
 */
export function evaluateWorkerFreshness(record: WorkerSessionRecord, now: number): WorkerFreshness {
  if (record.lifecycle === 'superseded' || record.lifecycle === 'removed') return 'unavailable';
  const age = Math.max(0, now - record.lastSeenAt);
  const window = record.heartbeat.freshnessMilliseconds;
  if (age <= window) return 'fresh';
  return age <= window * 3 ? 'stale' : 'unavailable';
}
