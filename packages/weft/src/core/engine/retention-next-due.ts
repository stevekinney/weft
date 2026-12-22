import { tryDecodeStorageKeyComponent } from '../../embedded/storage/src/index.ts';
import { KEYS } from '../../storage/keys.ts';
import { shouldPurgeWorkflowState } from './bulk-operations-purge.ts';
import type { EngineInternals } from './internals.ts';
import { hasUnresolvedDynamicSourceCandidate } from './registration.ts';
import { getMinimumRetentionMs } from './retention-scan.ts';
import { decodeWorkflowState } from './validation.ts';
import { getWorkflowRetentionDeadline } from './workflow-retention-deadline.ts';

/**
 * The earliest time a retention sweep has a run to purge, or `undefined` when no terminal run
 * carries a deadline.
 *
 * The retention deadline is the run's `updatedAt` plus the window its type and status resolve to,
 * and nothing indexes that sum. The `wf-terminal:` index orders terminal runs by `updatedAt`, so
 * this walks it oldest first, resolves each run's own deadline exactly as the sweep does
 * (`getWorkflowRetentionDeadline`, skipping a run that owes a finalizer or has no window), and stops
 * once no later run can beat the best deadline found: a run updated at `t` is due no earlier than
 * `t` plus the smallest window any policy configures. It reads the state of every run it examines,
 * and never writes.
 *
 * What bounds the walk is the runs with no deadline of their own, such as a completed run of a type
 * with no retention: they are examined on every call until a run with a deadline lets the walk
 * stop, and the sweep itself already examines every such run older than the smallest window on each
 * `runMaintenance()`. While a registered dynamic source has not been resolved its policy is unknown,
 * the smallest window cannot be trusted, and the walk cannot stop early.
 */
export async function nextRetentionDeadline(
  internals: EngineInternals,
): Promise<number | undefined> {
  const minimumRetentionMs = hasUnresolvedDynamicSourceCandidate(internals)
    ? null
    : getMinimumRetentionMs(internals);
  if (minimumRetentionMs === null && !hasUnresolvedDynamicSourceCandidate(internals)) {
    return undefined;
  }

  const prefix = KEYS.terminalWorkflowPrefix();
  let earliest: number | undefined;
  for await (const [key] of internals.storage.scan(prefix)) {
    const separatorIndex = key.indexOf(':', prefix.length);
    const updatedAt = Number(key.slice(prefix.length, separatorIndex));
    if (cannotBeat(earliest, minimumRetentionMs, updatedAt)) break;
    const workflowId = tryDecodeStorageKeyComponent(key.slice(separatorIndex + 1));
    const deadline =
      workflowId === null ? undefined : await retentionDeadlineOfRun(internals, workflowId);
    if (deadline !== undefined && (earliest === undefined || deadline < earliest)) {
      earliest = deadline;
    }
  }
  return earliest;
}

/** Whether a run updated at `updatedAt` is due no earlier than the best deadline found so far. */
function cannotBeat(
  best: number | undefined,
  minimumRetentionMs: number | null,
  updatedAt: number,
): boolean {
  return (
    best !== undefined && minimumRetentionMs !== null && updatedAt + minimumRetentionMs >= best
  );
}

/** One terminal run's own deadline, or `undefined` when it is gone, owes a finalizer, or has none. */
async function retentionDeadlineOfRun(
  internals: EngineInternals,
  workflowId: string,
): Promise<number | undefined> {
  const stateBytes = await internals.storage.get(KEYS.workflow(workflowId));
  if (!stateBytes) return undefined;
  const state = decodeWorkflowState(stateBytes);
  if (!(await shouldPurgeWorkflowState(internals, state, false, 0))) return undefined;
  return (await getWorkflowRetentionDeadline(internals, state)) ?? undefined;
}
