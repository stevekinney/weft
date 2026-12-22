/**
 * A schedule's cadence as pure functions of its state and an instant (COR-3185): when it fires
 * next, what a tick starts and misses, what a skip, an update or a resume leaves, and how a list of
 * schedules is filtered and paged. The engine's own schedule writes are built on these. They are
 * exported so a schedule kept outside an engine in Weft's `ScheduleState` shape, such as Bureau's
 * schedule controller on Temporal, reads its cadence exactly as Weft does, from Weft's own code.
 *
 * @module core/engine/schedule-planning
 */

export {
  earliestSkippableOccurrence,
  nextRunnableOccurrence,
  withoutSkip,
} from './schedule-controls.ts';
export { scheduleLateAfterMilliseconds, type ScheduleLatenessSource } from './schedule-lateness.ts';
export {
  describeMissedFires,
  gapMisses,
  lateMisses,
  retainMissedFires,
  type MissedScheduleOccurrences,
} from './schedule-missed-fires.ts';
export {
  collectDueScheduleTicks,
  findFiringScheduleOccurrence,
  getNextScheduleOccurrence,
  isFiringScheduleOccurrence,
  isSkippedOccurrence,
  withSkippedOccurrences,
  withSkipsFrom,
  type ScheduleTick,
} from './schedule-occurrence.ts';
export { scheduleAfterWork, type PlannedScheduleTimerWork } from './schedule-timer-occurrence.ts';
export { planScheduleTimerWork } from './schedule-timer.ts';
export { survivingSkips, updatedNextFireAt } from './schedule-update-cadence.ts';
export { resolveScheduleTimeZone, toScheduleSummary } from './schedules.ts';
export { matchesScheduleFilter, paginateScheduleSummaries } from './state-utilities.ts';
export {
  normalizeScheduleOptions,
  normalizeScheduleUpdateOptions,
} from './validation/schedule-options.ts';
export {
  coerceExpectedScheduleRevision,
  coerceScheduleOccurrence,
  normalizeScheduleFilter,
  normalizeScheduleSpec,
  type NormalizedScheduleSpec,
} from './validation/schedule.ts';
