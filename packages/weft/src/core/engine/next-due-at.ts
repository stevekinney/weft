/**
 * When `runMaintenance()` next has work to do ({@link nextDueAt}), for a host that wakes the engine
 * from an alarm and so has no timer of its own to rely on.
 *
 * Every durable source comes from a record the engine already writes: a timer under one of the
 * scheduler's five time-ordered key prefixes (a sleep, including a `ctx.sleep()` branch of
 * `ctx.race()` or `ctx.all()`, a retry backoff, an execution deadline, a condition deadline, a
 * delayed start, a schedule's next tick, a terminal cleanup, a teardown), and a retention deadline
 * derived from the terminal index. Manual workflow-lease renewal uses the registry's last committed
 * holder records. Two things have no record and are answered from memory instead:
 * a parent polling a child it lost to a checkpoint race, and a run this engine is still driving
 * toward the first durable record of its next wait.
 *
 * @module core/engine/next-due-at
 */
import type { ContextOperationRequest } from '../context.ts';
import { holdsArmedBranchSleep, isBranchSleepArmed } from './branch-sleep-timers.ts';
import { pendingChildOutcomePollCount } from './child-outcome-poll.ts';
import type { EngineInternals } from './internals.ts';
import { hasPendingLaunches } from './local-execution.ts';
import { nextRetentionDeadline } from './retention-next-due.ts';

/**
 * Whether the run holds a registration that a durable record or an outside event ends: a sleep or
 * signal wait whose timer or signal is already written, a `ctx.race()` or `ctx.all()` sleep whose
 * timer is stored, a condition, update or review wait, or an activity that deferred to an
 * out-of-band completion. A run with none is still executing.
 */
function holdsWaitRegistration(internals: EngineInternals, workflowId: string): boolean {
  return (
    internals.sleepResolversByWorkflow.has(workflowId) ||
    internals.signalWaitersByWorkflow.has(workflowId) ||
    internals.parkedInlineWorkflows.has(workflowId) ||
    internals.conditionWaiters.has(workflowId) ||
    internals.updateWaitersByWorkflow.has(workflowId) ||
    internals.reviewWaitersByWorkflow.has(workflowId) ||
    holdsArmedBranchSleep(internals, workflowId)
  );
}

/**
 * Whether an operation only waits on something a durable record or an outside event ends: a
 * signal, a child workflow (its own run, counted for itself), or a sleep branch whose timer is
 * stored. A `ctx.race()` or `ctx.all()` qualifies only when every branch does, because one
 * branch's wait says nothing about a sibling branch still executing (an activity, or a sleep whose
 * timer write has not landed) whose result leads the run to its next durable wait.
 */
function waitsOnlyOnRecordedEvents(
  internals: EngineInternals,
  workflowId: string,
  operation: ContextOperationRequest,
): boolean {
  switch (operation.type) {
    case 'wait-signal':
    case 'child-workflow':
      return true;
    case 'sleep':
      return isBranchSleepArmed(internals, workflowId, operation.operationId);
    case 'race':
    case 'parallel':
      return operation.operations.every((branch) =>
        waitsOnlyOnRecordedEvents(internals, workflowId, branch),
      );
    default:
      return false;
  }
}

/**
 * Whether this engine, running inline, is still driving a run toward its next durable wait: a
 * start queued or launching, a workflow body running between two operations, or an operation in
 * flight whose wait is not registered yet (an activity, or a sleep or signal wait whose timer or
 * record is not written). Work like this has written nothing a due time could be read from, so
 * the answer for it is "now": ask again once it has parked. A child-workflow operation is not
 * counted: the child is its own run, and counted for itself.
 */
function isDrivingRunsToTheirNextWait(internals: EngineInternals): boolean {
  if (hasPendingLaunches(internals)) return true;
  if (internals.inlineStrategy?.hasAdvanceInFlight() === true) return true;
  for (const [workflowId, { operation }] of internals.inFlightOperations) {
    if (operation.type === 'child-workflow') continue;
    if (
      (operation.type === 'race' || operation.type === 'parallel') &&
      !waitsOnlyOnRecordedEvents(internals, workflowId, operation)
    ) {
      return true;
    }
    if (!holdsWaitRegistration(internals, workflowId)) return true;
  }
  return false;
}

/**
 * The earliest epoch-millisecond time at which `runMaintenance()` has durable work to do, or
 * `undefined` when it has none. A time already past means the work is due now.
 */
export async function nextDueAt(internals: EngineInternals): Promise<number | undefined> {
  const now = internals.options.getNow();
  const candidates: number[] = [];
  if (isDrivingRunsToTheirNextWait(internals)) candidates.push(now);
  if (pendingChildOutcomePollCount(internals) > 0) {
    candidates.push(now + internals.options.workflowClaimRenewIntervalMs);
  }
  if (internals.options.backgroundTaskMode === 'manual') {
    const renewalDueAt = internals.workflowClaimRegistry?.nextRenewalDueAt();
    if (renewalDueAt !== undefined) candidates.push(renewalDueAt);
  }
  const timerDueAt = await internals.scheduler.nextDueAt();
  if (timerDueAt !== undefined) candidates.push(timerDueAt);
  const retentionDueAt = await nextRetentionDeadline(internals);
  if (retentionDueAt !== undefined) candidates.push(retentionDueAt);
  return candidates.length === 0 ? undefined : Math.min(...candidates);
}
