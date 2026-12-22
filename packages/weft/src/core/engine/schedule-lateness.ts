/**
 * When a schedule's occurrence is late (COR-1616, COR-3185): the limit past its fire time within
 * which a tick may still start it, which the schedule timer, the controls and a schedule kept
 * outside an engine all read.
 *
 * @module core/engine/schedule-lateness
 */

import type { EngineInternals } from './internals.ts';

/**
 * How far past one poll interval a tick may land before a non-backfill occurrence it reaches
 * counts as missed. The scheduler only sees an occurrence when a poll tick lands after it, so a
 * healthy engine reaches it up to a whole poll interval late, plus the tick's own drift
 * (COR-1616). Only lateness beyond both, such as an engine that was down, is a missed fire.
 */
const SCHEDULE_LATE_GRACE_MILLISECONDS = 1000;

/**
 * What the lateness of a schedule's tick is judged by: only the engine's poll interval. An engine's
 * internals are one; a schedule kept outside an engine names the interval it stands for.
 */
export type ScheduleLatenessSource = {
  /** The engine options the lateness is read from. */
  readonly options: Pick<EngineInternals['options'], 'schedulerPollIntervalMs'>;
};

/**
 * How long after its (jittered) fire time a non-backfill occurrence may be reached and still start
 * a run: one poll interval plus {@link SCHEDULE_LATE_GRACE_MILLISECONDS}. A tick that lands later
 * counts it, and every occurrence up to the tick, as missed.
 */
export function scheduleLateAfterMilliseconds(internals: ScheduleLatenessSource): number {
  return internals.options.schedulerPollIntervalMs + SCHEDULE_LATE_GRACE_MILLISECONDS;
}
