/**
 * The durable timer behind a `ctx.sleep()` branch of `ctx.race()` or `ctx.all()`.
 *
 * A branch sleep is stored as the same kind of record a top-level `ctx.sleep()` writes: a `sleep`
 * timer under `wf-deadline:{fireAt}:sleep:{workflowId}:{operationId}` with its
 * `timer-idx:sleep:{workflowId}:{operationId}` index, at the branch's checkpointed deadline and
 * with the run's execution token. The workflow id is in the timer id because a branch's operation
 * id (`race:{step}:{index}`, `parallel:{step}:{index}`) is the same in every workflow. That makes it a wake
 * source like any other timer: `engine.nextDueAt()` reports it, `runMaintenance()` fires it, and a
 * host evicted while the run is parked still has it after recovery replays the coordinator, which
 * re-arms the same key at the same deadline.
 *
 * The branch, not the scheduler, owns the wait: firing the timer only wakes the branch registered
 * here, with no acknowledgement round trip (the coordinator commits the result, and a crash before
 * that replays the branch past its deadline, which settles it at once). A branch that settles any
 * other way removes its timer, so a lost race leaves nothing due. A timer left behind by a crash
 * in between finds no branch when it fires and is collected (`shouldIgnoreUnclaimedSleepTimer`).
 * Engine disposal is the one exit that keeps the timer: the wait is still outstanding durably.
 *
 * @module core/engine/branch-sleep-timers
 */
import type { BatchOperation } from '../../embedded/storage/src/index.ts';
import type { ContextOperationRequest } from '../context.ts';
import { buildTimerBatchOperations } from '../scheduler/timer-batch.ts';
import type { TimerEntry } from '../types.ts';
import type { EngineInternals } from './internals.ts';
import { workflowExecutionTokenForWorkflow } from './strategy-helpers.ts';

type SleepOperation = Extract<ContextOperationRequest, { type: 'sleep' }>;

type BranchSleep = {
  wake: () => void;
  fireAt: number;
  workflowExecutionToken: string | undefined;
  /** Whether the timer write has committed, so the sleep is a wake source a host can rely on. */
  armed: boolean;
};

/** The branch sleeps waiting in each engine, by workflow id and then operation id. */
const BRANCH_SLEEPS = new WeakMap<EngineInternals, Map<string, Map<string, BranchSleep>>>();

/** Timer removals still in flight, by engine and workflow id, which a settling race awaits. */
const PENDING_REMOVALS = new WeakMap<EngineInternals, Map<string, Set<Promise<void>>>>();

export type BranchSleepTimer = {
  /** Settles once the timer write has committed or failed; rejects with the write's failure. */
  written: Promise<void>;
  /** Drop the branch's registration and, unless `keepStored`, remove its stored timer. */
  release: (keepStored: boolean) => void;
};

function branchSleepsOf(internals: EngineInternals): Map<string, Map<string, BranchSleep>> {
  let byWorkflow = BRANCH_SLEEPS.get(internals);
  if (byWorkflow === undefined) {
    byWorkflow = new Map();
    BRANCH_SLEEPS.set(internals, byWorkflow);
  }
  return byWorkflow;
}

/**
 * Store the timer for a branch sleep that is not yet due, and register `wake` for when it fires.
 * The registration comes first, so a tick that fires the timer the moment it is written finds it.
 */
export function armBranchSleepTimer(
  internals: EngineInternals,
  workflowId: string,
  operation: SleepOperation,
  wake: () => void,
): BranchSleepTimer {
  const workflowExecutionToken = workflowExecutionTokenForWorkflow(internals, workflowId);
  const sleep: BranchSleep = {
    wake,
    fireAt: operation.scheduledFireAt,
    workflowExecutionToken,
    armed: false,
  };
  const byWorkflow = branchSleepsOf(internals);
  let sleeps = byWorkflow.get(workflowId);
  if (sleeps === undefined) {
    sleeps = new Map();
    byWorkflow.set(workflowId, sleeps);
  }
  sleeps.set(operation.operationId, sleep);

  const timer: TimerEntry = {
    id: branchSleepTimerId(workflowId, operation.operationId),
    workflowId,
    fireAt: operation.scheduledFireAt,
    kind: 'sleep',
    ...(workflowExecutionToken === undefined ? {} : { workflowExecutionToken }),
  };
  // The deadline record exactly as written, token included, which the removal is fenced on.
  const [deadlineRecord] = buildTimerBatchOperations(timer);
  const written = (async () => {
    await internals.scheduler.schedule(timer);
    sleep.armed = true;
  })();

  const unregister = () => {
    const current = byWorkflow.get(workflowId);
    if (current?.get(operation.operationId) !== sleep) return;
    current.delete(operation.operationId);
    if (current.size === 0) byWorkflow.delete(workflowId);
  };

  return {
    written,
    release: (keepStored) => {
      unregister();
      if (keepStored) return;
      // Remove the timer only after its write has landed, or the removal could run first and
      // the write then leave it behind.
      trackRemoval(
        internals,
        workflowId,
        written.then(
          () => removeOwnTimer(internals, timer, deadlineRecord, () => isReplaced(byWorkflow)),
          () => undefined,
        ),
      );
    },
  };

  /** Whether a same-id replacement run has registered this branch since it settled. */
  function isReplaced(current: Map<string, Map<string, BranchSleep>>): boolean {
    const registered = current.get(workflowId)?.get(operation.operationId);
    return registered !== undefined && registered !== sleep;
  }
}

/**
 * The timer id of a branch sleep. Coordinator branches take ids such as `race:{step}:{index}`
 * that every workflow shares, so the workflow id qualifies them: two runs at the same step must
 * never share a timer.
 */
function branchSleepTimerId(workflowId: string, operationId: string): string {
  return `sleep:${workflowId}:${operationId}`;
}

/**
 * Remove a branch's own timer, never one a same-id replacement run (`onTerminalConflict:
 * 'start-new'`) has since written under the same id. With `conditionalBatch` the removal is
 * conditioned on the deadline record still holding this run's entry, token included, and on the
 * index still pointing at it, which also covers a replacement written by another engine or during
 * the removal's own reads. Without it, a same-engine replacement's registration is checked first.
 */
async function removeOwnTimer(
  internals: EngineInternals,
  timer: TimerEntry,
  deadlineRecord: BatchOperation | undefined,
  isReplaced: () => boolean,
): Promise<void> {
  if (internals.storage.capabilities().conditionalBatch && deadlineRecord?.type === 'put') {
    await internals.scheduler.cancel(timer.id, timer.workflowId, [
      { key: deadlineRecord.key, expectedValue: deadlineRecord.value },
    ]);
    return;
  }
  if (isReplaced()) return;
  await internals.scheduler.cancel(timer.id, timer.workflowId);
}

/**
 * A removal never rejects: a timer it fails to remove finds no branch when it fires and is
 * collected then, and the run's own next write meets the same storage and reports its failure.
 */
function trackRemoval(
  internals: EngineInternals,
  workflowId: string,
  removal: Promise<void>,
): void {
  const settled = removal.catch(() => undefined);
  let byWorkflow = PENDING_REMOVALS.get(internals);
  if (byWorkflow === undefined) {
    byWorkflow = new Map();
    PENDING_REMOVALS.set(internals, byWorkflow);
  }
  const pending = byWorkflow.get(workflowId) ?? new Set<Promise<void>>();
  byWorkflow.set(workflowId, pending);
  pending.add(settled);
  void settled.finally(() => {
    pending.delete(settled);
    if (pending.size === 0 && byWorkflow.get(workflowId) === pending) byWorkflow.delete(workflowId);
  });
}

/**
 * Wait for the timer removals of `workflowId`'s settled branch sleeps. Returns without a turn of
 * its own when there are none.
 */
export function settleBranchSleepTimerRemovals(
  internals: EngineInternals,
  workflowId: string,
): Promise<void> | undefined {
  const pending = PENDING_REMOVALS.get(internals)?.get(workflowId);
  if (pending === undefined || pending.size === 0) return undefined;
  return Promise.all(pending).then(() => undefined);
}

/**
 * Wake the branch sleep a fired `sleep` timer belongs to. Returns whether one did: `false` sends
 * the timer down the top-level sleep path, which collects a timer whose branch is gone.
 */
export function wakeBranchSleep(internals: EngineInternals, entry: TimerEntry): boolean {
  const prefix = branchSleepTimerId(entry.workflowId, '');
  if (!entry.id.startsWith(prefix)) return false;
  const operationId = entry.id.slice(prefix.length);
  const sleep = BRANCH_SLEEPS.get(internals)?.get(entry.workflowId)?.get(operationId);
  if (sleep === undefined) return false;
  // A timer from an earlier run that reused this operation id is not this branch's.
  if (entry.fireAt < sleep.fireAt) return false;
  if (entry.workflowExecutionToken !== sleep.workflowExecutionToken) return false;
  sleep.wake();
  return true;
}

/** Whether the branch sleep `operationId` of `workflowId` has its timer stored. */
export function isBranchSleepArmed(
  internals: EngineInternals,
  workflowId: string,
  operationId: string,
): boolean {
  return BRANCH_SLEEPS.get(internals)?.get(workflowId)?.get(operationId)?.armed === true;
}

/** Whether any branch sleep of `workflowId` has its timer stored. */
export function holdsArmedBranchSleep(internals: EngineInternals, workflowId: string): boolean {
  const sleeps = BRANCH_SLEEPS.get(internals)?.get(workflowId);
  if (sleeps === undefined) return false;
  for (const sleep of sleeps.values()) if (sleep.armed) return true;
  return false;
}
