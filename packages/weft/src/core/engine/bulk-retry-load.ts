/**
 * What a checkpoint-backed reactivation reads before it commits.
 *
 * @module core/engine/bulk-retry-load
 */
import { KEYS } from '../../storage/keys.ts';
import { deserializeCheckpoint } from '../checkpoint.ts';
import type { Checkpoint, WorkflowState } from '../types.ts';
import type { EngineInternals } from './internals.ts';
import { runningFailureTeardown } from './termination/failure-teardown.ts';
import { decodeWorkflowState } from './validation.ts';

/** The failed attempt is still tearing down: nothing may be written, so wait and ask again. */
export type AwaitingFailureTeardown = {
  readonly teardown: Promise<unknown>;
};

type LoadedFailedWorkflow = {
  readonly currentState: WorkflowState;
  readonly checkpoint: Checkpoint;
};

/**
 * Re-reads the workflow's current state and checkpoint fresh on every attempt of the reactivation's
 * retry loop and validates both are still in the shape a checkpoint-backed reactivation requires.
 * While a teardown of the failed attempt is running it answers that instead (`failure-teardown.ts`).
 */
export async function loadFailedWorkflowForReactivation(
  internals: EngineInternals,
  workflowId: string,
): Promise<LoadedFailedWorkflow | AwaitingFailureTeardown> {
  const currentStateBytes = await internals.storage.get(KEYS.workflow(workflowId));
  if (currentStateBytes === null) {
    throw new Error('Workflow no longer exists');
  }
  const currentState = decodeWorkflowState(currentStateBytes);
  if (currentState.status !== 'failed') {
    throw new Error(`Workflow is ${currentState.status}, not failed`);
  }

  const currentCheckpointBytes = await internals.storage.get(KEYS.checkpoint(workflowId));
  if (currentCheckpointBytes === null) {
    throw new Error('Checkpoint no longer exists');
  }
  // Asked after `failed` was read: a teardown is registered before that write is issued.
  const teardown = runningFailureTeardown(internals, workflowId);
  if (teardown !== undefined) return { teardown };
  return { currentState, checkpoint: deserializeCheckpoint(currentCheckpointBytes) };
}
