/**
 * `recoverAll()`'s per-entry error isolation — split out of `transition.ts`,
 * which has no headroom under this repository's 500-line implementation-file
 * ceiling for the WFT-134 claim-release wrapping `recoverEntryOrIsolateFailure`
 * needed (mirrors `resume-body.ts`'s same split). This file's own job is just
 * the branch-matching: given the error `resume()` rejected with, either
 * isolate it to just this workflow (returning `null`) or rethrow it.
 *
 * @module core/engine/lifecycle/recovery-isolation
 */

import { RegExpExtensionDecodeError } from '../../codec/extension-codec.ts';
import { WorkflowRecoverySkippedEvent } from '../../events.ts';
import { VersionMismatchError } from '../../versioning.ts';
import { DynamicWorkflowSourceUnavailableError } from '../dynamic-source-errors.ts';
import { TERMINAL_STATUSES } from '../guards.ts';
import type { WorkflowHandle } from '../handles.ts';
import type { EngineInternals } from '../internals.ts';
import { WorkflowClaimUnavailableError } from '../lease-errors.ts';
import { rememberSkippedRecoveryClaim } from '../next-due-at.ts';
import {
  PinnedWorkflowRevisionDivergedError,
  WorkflowRevisionUnavailableError,
} from '../revision-errors.ts';
import { isRecoveryRecordCorruption } from '../stored-record-decode.ts';
import type { LifecycleCallbacks, RecoverAllOptions } from './shared.ts';
import { WorkflowNotResumableError } from './workflow-not-resumable-error.ts';

/** A checkpoint this runtime cannot decode, or a damaged checkpoint or event-log row of the run. */
function isUndecodableRecoveryRecord(workflowId: string, error: unknown): error is Error {
  return (
    error instanceof RegExpExtensionDecodeError || isRecoveryRecordCorruption(workflowId, error)
  );
}

/**
 * Whether `error` leaves the run untouched and skipped, the batch going on: another engine holds
 * the claim, or the run is pinned to a build that declares another revision than the code this
 * engine registered. The latter wrote nothing and ran no body, so the run stays `running`, byte
 * for byte, for a matching build. One divergent run must not stop the rest of the batch (a Durable
 * Object recovering in its constructor could not start), so it is reported and skipped.
 */
function skippedWithoutFailing(
  workflowId: string,
  callbacks: LifecycleCallbacks,
  error: unknown,
  internals: EngineInternals,
): boolean {
  if (error instanceof WorkflowClaimUnavailableError) {
    rememberSkippedRecoveryClaim(internals, workflowId);
    return true;
  }
  if (!(error instanceof PinnedWorkflowRevisionDivergedError)) return false;
  callbacks.dispatchEvent(
    new WorkflowRecoverySkippedEvent(workflowId, error.workflowType, 'pinned-revision-diverged'),
  );
  return true;
}

/**
 * Isolate one `recoverAll()` entry's failure to just this workflow when it
 * matches a known-recoverable error, committing the matching `failWorkflowForXxx`
 * fenced write; rethrows anything else, including an opted-in
 * `VersionMismatchError` throw. See `transition.ts`'s `recoverEntryOrIsolateFailure`
 * for the caller-side claim-release wrapping around this.
 */
export async function isolateRecoveryFailure(
  workflowId: string,
  callbacks: LifecycleCallbacks,
  options: RecoverAllOptions | undefined,
  error: unknown,
  internals: EngineInternals,
): Promise<WorkflowHandle | null> {
  if (isUndecodableRecoveryRecord(workflowId, error)) {
    await callbacks.failWorkflowForCheckpointDecodeError(workflowId, error);
    return null;
  }
  if (error instanceof VersionMismatchError && options?.versionMismatchPolicy !== 'throw') {
    await callbacks.failWorkflowForVersionMismatch(workflowId, error);
    return null;
  }
  if (skippedWithoutFailing(workflowId, callbacks, error, internals)) {
    return null;
  }
  if (error instanceof WorkflowNotResumableError && TERMINAL_STATUSES.has(error.status)) {
    // The preflight read this run as `running`, and the resume found it terminal: another drive,
    // the claim reclaim's for a lapsed claim in this very batch, say, completed it in between. The
    // run was recovered elsewhere, which is not a failure of this batch, and the batch goes on. A
    // non-terminal status that a resume cannot continue is still surfaced (COR-1593).
    return null;
  }
  if (error instanceof WorkflowRevisionUnavailableError) {
    // `recoverAll()`'s preload barrier classified this entry's
    // `(type, revision)` group `unavailable` before the loop started;
    // `resume()` reached this cached error via the batch-local,
    // closure-scoped `resolveExecutableRegistrationForRevision()` wrapper
    // AFTER acquiring this workflow's claim and loading its
    // terminal-cleanup tracking, so this commits cleanly under
    // `ownership: 'workflow-lease'` instead of racing an unfenced write.
    await callbacks.failWorkflowForRevisionUnavailable(workflowId, error);
    return null;
  }
  if (error instanceof DynamicWorkflowSourceUnavailableError) {
    // A legacy (revision-undefined) run on a dynamic source with a single
    // registered candidate falls through to the ordinary active-pointer
    // resolve inside `resolveExecutableRegistrationForRevision()`, which
    // can still fail with THIS error (a load failure, or an
    // ambiguous-revision race against a concurrent removal) rather than
    // `WorkflowRevisionUnavailableError` — isolate the same way.
    await callbacks.failWorkflowForUnavailableDynamicSource(workflowId, error);
    return null;
  }
  throw error;
}
