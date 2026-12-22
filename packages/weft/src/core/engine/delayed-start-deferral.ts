/**
 * The deferral of a due delayed start that this engine refuses to run (COR-3120), split out of
 * `operations-time.ts`'s `startDelayedWorkflow`. A scan reads only the first due entries, in key
 * order, so a refused entry left in place would sit at the head of every scan and starve each
 * delayed start behind it, including those this engine can start. The deferral moves its timer
 * later, as one conditional batch over everything it read, so a cancel or a same-id replacement
 * that commits in between wins and nothing is written.
 *
 * @module core/engine/delayed-start-deferral
 */
import type { ConditionalBatchCondition } from '../../embedded/storage/src/index.ts';
import { KEYS } from '../../storage/keys.ts';
import { decode } from '../codec.ts';
import { buildTimerBatchOperations } from '../scheduler.ts';
import type { TimerEntry, WorkflowState } from '../types.ts';
import { commitFencedEngineWriteAllowingPreconditionFailure } from './fenced-write.ts';
import type { EngineInternals } from './internals.ts';
import { resumedRunDivergesFromWorkerBinding } from './pinned-revision-guard.ts';

/** How long a delayed start this engine cannot honor waits before this engine reads it again. */
const DIVERGENT_DELAYED_START_RETRY_MILLISECONDS = 10_000;

/**
 * Moves the timer of the due delayed start `entry` to a later time when its run is still the
 * pending one this engine refuses. The run's stored bytes are untouched and the timer keeps its id,
 * so a cancel still finds it; the engine that registers the bound revision starts the run once the
 * timer is due again. The state, the timer and its index are read once, re-checked, and required
 * unchanged by the commit: a cancellation deletes the timer and a replacement rewrites the state
 * and the index, either of which makes the commit write nothing. The caller retains the entry, so
 * the scheduler deletes nothing either.
 */
export async function deferDivergentDelayedStart(
  internals: EngineInternals,
  entry: TimerEntry,
  resolvedRevision: string | undefined,
): Promise<void> {
  const { storage } = internals;
  const timerKey = KEYS.delayedStart(entry.fireAt, entry.workflowId);
  const indexKey = `timer-idx:${entry.id}`;
  const stateKey = KEYS.workflow(entry.workflowId);
  const [stateBytes, timerBytes, indexBytes] = await Promise.all([
    storage.get(stateKey),
    storage.get(timerKey),
    storage.get(indexKey),
  ]);
  if (stateBytes === null || timerBytes === null || indexBytes === null) return;
  if (decode(indexBytes) !== timerKey) return;
  const state = decode(stateBytes) as WorkflowState;
  if (
    state.status !== 'pending' ||
    !(await resumedRunDivergesFromWorkerBinding(internals, state, resolvedRevision))
  ) {
    return;
  }

  const fireAt = internals.options.getNow() + DIVERGENT_DELAYED_START_RETRY_MILLISECONDS;
  const unchanged: ConditionalBatchCondition[] = [
    { key: stateKey, expectedValue: stateBytes },
    { key: timerKey, expectedValue: timerBytes },
    { key: indexKey, expectedValue: indexBytes },
  ];
  await commitFencedEngineWriteAllowingPreconditionFailure(
    internals,
    null,
    [{ type: 'delete', key: timerKey }, ...buildTimerBatchOperations({ ...entry, fireAt })],
    unchanged,
  );
}
