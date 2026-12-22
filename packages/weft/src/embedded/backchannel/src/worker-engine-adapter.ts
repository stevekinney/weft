import type { WorkerHeartbeat, WorkerRegistrationRequest } from './worker-contract-schemas.ts';
import type {
  WorkerActivityAttempt,
  WorkerActivityRequest,
  WorkerAuthorityCheck,
  WorkerCandidateIdentity,
  WorkerEligibilitySnapshot,
  WorkerRefusal,
} from './worker-eligibility-types.ts';
import { recheckRunningWorkerCandidate, recheckWorkerCandidate } from './worker-eligibility.ts';
import { readOwnActivityRequest } from './worker-request-snapshot.ts';

/**
 * The engine side of the Worker contract: the minimal adapter a Weft worker or a Temporal Activity
 * host implements, and the one function that hands it an authorized Activity. Like the selector it
 * owns no queue, lease or retry.
 *
 * @module worker-engine-adapter
 */

/** What an engine adapter receives with every callback. */
export type WorkerAdapterContext = Readonly<{
  /** Aborts when the work is cancelled, a drain's deadline passes or the host shuts down. */
  signal: AbortSignal;
  /** Re-reads current authority on demand. An adapter calls it before any step that spends authority. */
  currentAuthority: () => WorkerAuthorityCheck;
}>;

/** An adapter's answer to an admission question. */
export type WorkerAdmission =
  Readonly<{ admitted: true }> | Readonly<{ admitted: false } & WorkerRefusal>;

/**
 * The minimal surface an engine (Weft or a Temporal Activity host) implements. There is no
 * operation that downloads code, runs a shell command or reads a file: an adapter only starts,
 * advertises, admits, reports liveness, cancels and drains the Activities it already hosts.
 */
export interface WorkerEngineAdapter {
  /**
   * Runs one engine attempt of an authorized request. Called only after authority was re-read.
   *
   * The promise is the whole attempt: it settles when the attempt ends, not when the engine accepts
   * it, so a host may hold the attempt's capacity until then. Resolving means completed. Rejecting
   * while `context.signal` has not aborted means the Activity failed.
   *
   * An adapter that has lost contact with its engine does not know the outcome, so it must not
   * reject as if the Activity failed. It leaves the promise unsettled until `context.signal`
   * aborts and may reject then, which a host records as unknown. This interface has no way to
   * report an unknown outcome before an abort.
   */
  start(
    request: WorkerActivityRequest,
    attempt: WorkerActivityAttempt,
    context: WorkerAdapterContext,
  ): Promise<void>;
  /** Describes the Worker for registration, as a claim the control plane verifies or clamps. */
  advertise(context: WorkerAdapterContext): Promise<WorkerRegistrationRequest>;
  /** Decides whether the host itself will take the request now. */
  admit(request: WorkerActivityRequest, context: WorkerAdapterContext): Promise<WorkerAdmission>;
  /** Produces the next liveness report for the given registration. */
  heartbeat(
    registrationId: string,
    generation: number,
    context: WorkerAdapterContext,
  ): Promise<WorkerHeartbeat>;
  /** Cancels the logical operation's in-flight attempt. */
  cancel(operationId: string, context: WorkerAdapterContext): Promise<void>;
  /** Stops taking new work and lets in-flight work finish. */
  drain(context: WorkerAdapterContext): Promise<void>;
}

/** The result of an attempt to dispatch. A refusal means the adapter was not called. */
export type WorkerDispatchResult =
  Readonly<{ dispatched: true }> | Readonly<{ dispatched: false } & WorkerRefusal>;

/**
 * Dispatches a selected Activity to an adapter. Authority is read fresh, here, after the selection
 * and immediately before `start`: a candidate whose grant was revoked, whose connection changed or
 * whose registration was replaced since the selection is refused and the adapter is never invoked.
 * There is no retry and no fallback to another candidate; a caller selects again if it wants one.
 */
export async function dispatchWorkerActivity(
  input: Readonly<{
    adapter: WorkerEngineAdapter;
    request: WorkerActivityRequest;
    attempt: WorkerActivityAttempt;
    selected: WorkerCandidateIdentity;
    readSnapshot: () => WorkerEligibilitySnapshot;
    signal: AbortSignal;
  }>,
): Promise<WorkerDispatchResult> {
  const { adapter, attempt, readSnapshot, signal } = input;
  // Copied before the first await, so a caller cannot change what is re-authorized afterwards.
  const request = readOwnActivityRequest(input.request);
  if (request === undefined) {
    return { dispatched: false, outcome: 'unavailable', reason: 'unsafe_request' };
  }
  const selected = structuredClone(input.selected);
  const check = recheckWorkerCandidate(request, selected, readSnapshot());
  if (!check.ok) return { dispatched: false, outcome: check.outcome, reason: check.reason };
  const currentAuthority = (): WorkerAuthorityCheck =>
    recheckRunningWorkerCandidate(request, selected, readSnapshot());
  await adapter.start(request, attempt, { signal, currentAuthority });
  return { dispatched: true };
}
