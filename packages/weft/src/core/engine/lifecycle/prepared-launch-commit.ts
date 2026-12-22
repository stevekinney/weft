import { KEYS } from '../../../storage/keys.ts';
import { encode } from '../../codec.ts';
import { buildTimerBatchOperations, normalizeStorageTimestamp } from '../../scheduler.ts';
import type { StartWorkflowOptions, WorkflowState } from '../../types.ts';
import { commitFencedEngineWrite } from '../fenced-write.ts';
import type { EngineInternals } from '../internals.ts';
import {
  recordLaunchPending,
  settleUncommittedLaunch,
  type PendingLaunch,
} from '../local-execution.ts';
import { decodeWorkflowState } from '../validation.ts';
import {
  refreshWorkflowVisibilityMaintenance,
  visibilityIndexOperations,
} from '../workflow-visibility-maintenance.ts';
import type { LifecycleCallbacks } from './shared.ts';
import { parseStartOptionDuration } from './start-state.ts';

export function resolveLaunchExecutionDeadline(
  internals: EngineInternals,
  workflowId: string,
  options: StartWorkflowOptions | undefined,
  now: number,
  callbacks: LifecycleCallbacks,
): number | undefined {
  if (options?.executionTimeout === undefined) {
    return undefined;
  }
  // Already validated for format at `prepareWorkflow()` time; recomputed
  // fresh here so the deadline counts from launch, not from prepare.
  const executionTimeoutMs = parseStartOptionDuration(
    internals,
    options.executionTimeout,
    'options.executionTimeout',
    callbacks,
  );
  return normalizeStorageTimestamp(
    now + executionTimeoutMs,
    `Execution timeout for workflow "${workflowId}"`,
  );
}

export async function commitPendingToRunning(
  internals: EngineInternals,
  workflowId: string,
  executionDeadline: number | undefined,
  now: number,
  claimEpoch: Uint8Array | undefined,
): Promise<{ state: WorkflowState; launch: PendingLaunch } | null> {
  const stateBytes = await internals.storage.get(KEYS.workflow(workflowId));
  const latestState = stateBytes === null ? null : decodeWorkflowState(stateBytes);
  if (!latestState || latestState.status !== 'pending') {
    return null;
  }

  const nextRunningState: WorkflowState = {
    ...latestState,
    status: 'running',
    startedAt: now,
    updatedAt: now,
    ...(executionDeadline !== undefined && { executionDeadline }),
  };

  const visibilityMaintenance = refreshWorkflowVisibilityMaintenance(internals);
  if (visibilityMaintenance !== undefined) await visibilityMaintenance;
  const operations = [
    {
      type: 'put' as const,
      key: KEYS.workflow(workflowId),
      value: encode(nextRunningState),
    },
    ...visibilityIndexOperations(internals, latestState, nextRunningState),
    ...(executionDeadline !== undefined
      ? buildTimerBatchOperations({
          id: `deadline:${workflowId}`,
          workflowId,
          fireAt: executionDeadline,
          kind: 'execution-deadline',
        })
      : []),
  ];

  // Launching before the commit that makes the run visible as `running`, under the claim held
  // since `prepare()`: a reclaim that lists that claim and resumes once the batch has applied, in
  // the turns before this continuation, already finds the marker and defers (COR-1625). While the
  // run is still `pending` the record changes nothing a reader sees.
  const launch = recordLaunchPending(internals, workflowId);
  try {
    // Ownership was already acquired when `prepareWorkflow()`'s create batch
    // committed (unlike a delayed start's create batch, which is deliberately
    // claim-less) — fence on the already-held epoch, exactly like any other
    // write this engine makes for a workflow it already owns.
    await commitFencedEngineWrite(
      internals,
      workflowId,
      operations,
      [
        { key: KEYS.workflow(workflowId), expectedValue: stateBytes },
        ...(claimEpoch === undefined
          ? []
          : [{ key: KEYS.workflowOwnerEpoch(workflowId), expectedValue: claimEpoch }]),
      ],
      () => new Error(`Launch transition for workflow "${workflowId}" lost its CAS race.`),
    );
  } catch (error) {
    // The run is not running under this launch: settle only the record. The claim stays as
    // `prepare()` left it, and the error reaches the caller as it always did.
    settleUncommittedLaunch(internals, launch);
    throw error;
  }
  return { state: nextRunningState, launch };
}
