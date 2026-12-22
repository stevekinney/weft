/**
 * The failed attempts whose teardown is still running (COR-3024).
 *
 * `failed` is durable before the attempt is done with the run: it still releases its slot, rewrites
 * the attributes, cancels the deadline timer, releases its claim, drops what this engine holds for
 * the id, sweeps its scratch records and rejects its result waiter. A retry reactivates the same
 * run, with the same execution token and generation, so none of those steps can tell the retried
 * attempt from the failed one, and the retried attempt has no `ExecutionAttempt` of its own until
 * `resume` adopts it. A reactivation therefore waits here and commits only once no teardown of the
 * id is running.
 *
 * Held beside the engine rather than on `EngineInternals`, like the execution attempts.
 */
import type { EngineInternals } from '../internals.ts';

const teardownsByEngine = new WeakMap<EngineInternals, Map<string, Set<Promise<void>>>>();

export type FailureTeardown = {
  /** Count work the teardown starts and does not await as part of it; returns that work. */
  readonly track: (work: Promise<void>) => Promise<void>;
  /** The attempt starts nothing more: the teardown is over once the tracked work settles. */
  readonly end: () => void;
};

/**
 * Register a failure of `workflowId`. Call it before the failure write is issued, so whoever reads
 * `failed` finds the teardown registered, and `end` it on every exit.
 */
export function beginFailureTeardown(
  internals: EngineInternals,
  workflowId: string,
): FailureTeardown {
  const byWorkflow = teardownsByEngine.get(internals) ?? new Map<string, Set<Promise<void>>>();
  teardownsByEngine.set(internals, byWorkflow);
  const running = byWorkflow.get(workflowId) ?? new Set<Promise<void>>();
  byWorkflow.set(workflowId, running);
  const over = Promise.withResolvers<void>();
  running.add(over.promise);
  const tracked: Promise<void>[] = [];
  return {
    track: (work) => {
      tracked.push(work);
      return work;
    },
    end: () => {
      void Promise.allSettled(tracked).finally(() => {
        running.delete(over.promise);
        if (running.size === 0) byWorkflow.delete(workflowId);
        over.resolve();
      });
    },
  };
}

/** Resolves when the teardowns of `workflowId` now running are over; `undefined` when none is. */
export function runningFailureTeardown(
  internals: EngineInternals,
  workflowId: string,
): Promise<unknown> | undefined {
  const running = teardownsByEngine.get(internals)?.get(workflowId);
  return running === undefined ? undefined : Promise.all(running);
}
