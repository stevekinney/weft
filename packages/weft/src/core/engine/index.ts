import { replaceScheduleInput as replaceScheduleInputFromInternals } from './schedule-input.ts';
/* oxlint-disable max-lines -- Engine's public overload signatures (~191 lines: register/start/signal/update/query, the five bulk dry-run-vs-commit methods, schedule, and static create) plus member JSDoc (~130 lines) ARE the published declaration surface, gated byte-for-byte by verify:jsdoc:declarations and the scoped Engine class-block .d.ts oracle; the irreducible declaration floor alone (>=531 lines, counted with skipBlankLines:false skipComments:false) exceeds the 500 ceiling before any method body is counted. The aggressive class split was attempted (task 3765ffa6, documentation/engine-split-log/PR-33.md): a class-expression mixin regresses the emitted .d.ts (Engine extends a synthetic any-typed Engine_base intersection; schedule methods leave the Engine block), and a verbatim class move only relocates this suppression because max-lines is repo-wide; rejected. All extractable bodies live in ~90 sibling modules under src/core/engine/. */
import {
  requireStorageCapability,
  type Storage as WeftStorage,
} from '../../embedded/storage/src/index.ts';
import { AlertManager } from '../../alerting/alert-manager.ts';
import type { AlertStateSnapshot } from '../../alerting/types.ts';
import { KEYS } from '../../storage/keys.ts';
import {
  ActivityRegistry,
  type ActivityMetadata,
  type ActivityRegistrationOptions,
  type RegisteredActivityFunction,
} from '../activity-registry.ts';
import { AtomicState, type AtomicStateOptions } from '../atomic-state.ts';
import type { WorkflowRevisionRecord } from '../catalog/index.ts';
import { deserializeCheckpoint } from '../checkpoint.ts';
import type { StoredStreamChunk } from '../context.ts';
import { createHandleCacheFinalizer } from '../engine-helpers.ts';
import type { TypedEventTarget, WeftEventMap } from '../events.ts';
import {
  RealmStateChangedEvent,
  RemoteActivityQueuedEvent,
  SignalDeliveredEvent,
} from '../events.ts';
import {
  WorkflowRevisionActivatedEvent,
  WorkflowRevisionDrainingEvent,
} from '../events/catalog-events.ts';
import type { Interceptor } from '../interceptor.ts';
import { ReviewCoordinator, type ReviewRequest } from '../review/index.ts';
import { Scheduler } from '../scheduler.ts';
import type { WorkflowSourceHandle } from '../source/index.ts';
import { StartWorkflowValidationError } from '../start-workflow-validation.ts';
import {
  messageName,
  type AnyActivityDefinition,
  type AnyWorkflowDefinition,
  type AttributeFilterKey,
  type BulkCancelResult,
  type BulkDeleteResult,
  type BulkOperationCommitOptions,
  type BulkOperationDryRunOptions,
  type BulkOperationDryRunResult,
  type BulkRetryFailedResult,
  type BulkSignalAllCommitOptions,
  type BulkSignalAllDryRunOptions,
  type BulkSignalResult,
  type BulkTagResult,
  type CancelWorkflowDryRunResult,
  type CancelWorkflowResult,
  type CheckpointState,
  type CheckpointSummary,
  type CompareOptions,
  type CoordinatedUpdateResult,
  type DefaultActivityTypes,
  type DefaultWorkflowRegistry,
  type EnginePatch,
  type EngineReconfigureResult,
  type ForkComparison,
  type ForkOptions,
  type ForkPreview,
  type InferActivityEntries,
  type InferActivityEntry,
  type InferWorkflowEntries,
  type InferWorkflowEntry,
  type ListFilter,
  type ListOptions,
  type MessageName,
  type PaginatedResult,
  type PendingAsyncActivityListOptions,
  type PendingAsyncActivityPage,
  type PruneCheckpointsOptions,
  type PruneCheckpointsResult,
  type PurgeResult,
  type QueryDefinition,
  type RegisteredWorkflowDefinition,
  type RetentionOverview,
  type RetryFailedWorkflowResult,
  type ReviewListEntry,
  type ReviewListFilter,
  type RunConcurrencySnapshot,
  type ScheduleDefinition,
  type ScheduleFilter,
  type ScheduleMissedFire,
  type ScheduleOptions,
  type ScheduleSkipOptions,
  type ScheduleSpec,
  type ScheduleSummary,
  type ScheduleTransitionOptions,
  type ScheduleTriggerResult,
  type ScheduleUnskipOptions,
  type ScheduleUpdateOptions,
  type SearchAttributeValue,
  type SignalDefinition,
  type SignalDeliveryOptions,
  type StartOrSignalOptions,
  type StartOrSignalSignal,
  type StartWorkflowOptions,
  type SubmitReviewOptions,
  type TypedListFilter,
  type UpdateDefinition,
  type WorkerOutboundMessage,
  type WorkflowEvent,
  type WorkflowFinalizerStatus,
  type WorkflowInput,
  type WorkflowOutput,
  type WorkflowReplay,
  type WorkflowScheduleProvenance,
  type WorkflowServices,
  type WorkflowServicesUnion,
  type WorkflowState,
  type WorkflowSummary,
  type WorkflowTimelineEntry,
} from '../types.ts';
import type { TimerEntry } from '../types/checkpoint.ts';
import { PREPARED_WORKFLOW_ABANDONED_REASON } from '../types/history-policy.ts';
import type { WorkflowAlreadyRegistered } from '../types/workflow-builder.ts';
import { UpdateCoordinator } from '../updates.ts';
import type { WorkflowLogsResult } from '../workflow-log-codec.ts';
import {
  aggregate as aggregateWorkflows,
  type AggregateOptions,
  type AggregateResult,
} from './aggregate.ts';
import {
  completeAsyncActivity as completeAsyncActivityFromInternals,
  failAsyncActivity as failAsyncActivityFromInternals,
} from './async-activity-completion.ts';
import {
  listPendingAsyncActivities as listPendingAsyncActivitiesFromInternals,
  recoverPendingAsyncActivities,
} from './async-activity-records.ts';
import { broadcast as broadcastFromInternals, type BroadcastCallbacks } from './broadcast.ts';
import { purge as purgeWorkflows } from './bulk-operations-purge-commit.ts';
import { purgeWorkflowById } from './bulk-operations-purge.ts';
import {
  cancelAll as cancelAllWorkflows,
  deleteAll as deleteAllWorkflows,
  retryFailedAll as retryFailedAllWorkflows,
  signalAll as signalAllWorkflows,
  tagAll as tagAllWorkflows,
  untagAll as untagAllWorkflows,
} from './bulk-operations.ts';
import { createTimeOperationCallbacks as createTimeOperationCallbacksForEngine } from './callback-creators-bundles.ts';
import { createPendingUpdateCallbacks as createPendingUpdateCallbacksForEngine } from './callback-creators-core.ts';
import { createScheduleCallbacks as createScheduleCallbacksForEngine } from './callback-creators-schedule.ts';
import {
  createBroadcastCallbacks as createBroadcastCallbacksForEngine,
  createInlineParkingCallbacks as createInlineParkingCallbacksForEngine,
  createLifecycleCallbacks as createLifecycleCallbacksForEngine,
  createRegistrationCallbacks as createRegistrationCallbacksForEngine,
  createTerminationCallbacks as createTerminationCallbacksForEngine,
  createUpdateCallbacks as createUpdateCallbacksForEngine,
} from './callback-creators.ts';
import { registerCancelHandler } from './cancel-handlers.ts';
import { ensureWorkflowCatalogReady, isWorkflowCatalogReady } from './catalog-readiness.ts';
import { pruneCheckpoints as pruneCheckpointsFromInternals } from './checkpoint-prune.ts';
import {
  getCheckpointAt as getCheckpointStateAt,
  getEvents as getWorkflowEvents,
  getTimeline as getWorkflowTimeline,
  listCheckpoints as listCheckpointHistory,
  replayTo as replayWorkflowToCheckpoint,
} from './checkpoint-reads.ts';
import { pollChildOutcomes } from './child-outcome-poll.ts';
import { compareFork as compareForkFromInternals } from './compare-fork.ts';
import {
  copyWorkflowDefinition,
  createActivityWorkerDispatcher,
  createExecutionStrategyBundle,
  createRemoteActivityBroker,
  definitionEntries,
  resolveEngineInterceptors,
  resolveEngineOptions,
  resolveEngineStorage,
  typedEngineView,
  type EmptyActivityDefinitions,
  type EmptyWorkflowDefinitions,
  type EngineCreateRuntimeOptions,
  type KnownWorkflowNames,
} from './construction.ts';
import { disposeEngine } from './disposal.ts';
import {
  canResolveRevisionLocally,
  getResolvedDynamicRegistration,
} from './dynamic-source-execution.ts';
import {
  type ActivityDefinitionName,
  type EngineCreateOptions,
  type EngineCreateWorkflowRegistry,
  type RegisteredActivityDefinitionExecute,
  type UnknownWorkflowNameWhenDefaultRegistryIsEmpty,
} from './engine-create-types.ts';
import type { EngineConstructorOptions } from './engine-internal-types.ts';
import {
  consumeNextEngineLeakWarningTokenForTesting,
  engineCleanupIntervalFinalizer,
  type EngineCleanupIntervalDisposalTracker,
} from './engine-leak-warnings.ts';
import {
  createCleanupIntervalTick,
  createQueuedInlineWorkflowStartHandler,
  createSecondInstanceDetectorResolver,
  createStorageSizeReportTick,
  drainQueuedInlineWorkflowStartsForEngine,
  flushQueuedInlineWorkflowStartsForEngine,
  isActivityDefinition,
  shouldStartEngineScheduler,
  validateEngineCreateBackgroundTaskOptions,
} from './engine-runtime-helpers.ts';
import type { EngineStateNamespace } from './engine-state-namespace.ts';
import {
  createEngineWorkflowsNamespace,
  type EngineWorkflowsNamespace,
} from './engine-workflows-namespace.ts';
import {
  EngineCreateNameMismatchError,
  EngineDisposalError,
  EngineDisposedError,
  StartOrSignalConflictError,
} from './errors.ts';
import { isLaunchedUnderClaim } from './execution-attempts.ts';
import { assertLeaseHeldForEngineWork, commitFencedEngineWrite } from './fenced-write.ts';
import { recordFinalizerState } from './finalizer-state.ts';
import { getFinalizerStatus as getFinalizerStatusFromInternals } from './finalizer-status.ts';
import { forwardWorkflowEventToHandle } from './handle-event-forwarding.ts';
import {
  createWorkflowHandleWithResultPromise as createWorkflowHandleWithResultPromiseFromInternals,
  getWorkflowResultPromise as getWorkflowResultPromiseFromInternals,
  pollPendingCrossEngineResultWaiters,
} from './handle-result.ts';
import {
  HANDLE_RESULT_PROMISE,
  WorkflowHandle,
  type PreparedWorkflowHandle,
  type WorkflowClaimHandle,
} from './handles.ts';
import {
  handleStrategyMessage as handleStrategyMessageFromInternals,
  resumeParkedInlineWorkflow as resumeParkedInlineWorkflowFromInternals,
  type InlineParkingCallbacks,
} from './inline-parking.ts';
import {
  getInternals,
  initializeInternals,
  peekInternals,
  type EngineInternals,
} from './internals.ts';
import { ENGINE_LEASE_LOST_WARNING_NAME, handleDeposition } from './lease-deposition.ts';
import { WorkflowClaimUnavailableError } from './lease-errors.ts';
import { dispatchLeaseHealthIfChanged, readEngineLeaseHealth } from './lease-health-events.ts';
import type { EngineLeaseHealth, LeaseLostReason } from './lease-health.ts';
import { createLeaseManager } from './lease-manager.ts';
import {
  abandonPreparedWorkflow as abandonPreparedWorkflowFromLifecycle,
  acquireReservedWorkflowClaim,
  adoptPreparedWorkflow as adoptPreparedWorkflowFromLifecycle,
  fork as forkFromLifecycle,
  getRunByIdempotencyKey as getRunByIdempotencyKeyFromLifecycle,
  launchPreparedWorkflow as launchPreparedWorkflowFromLifecycle,
  prepareWorkflow as prepareWorkflowFromLifecycle,
  recoverAll as recoverAllFromLifecycle,
  releasePreparedWorkflow as releasePreparedWorkflowFromLifecycle,
  resume as resumeFromLifecycle,
  startOrSignal as startOrSignalFromLifecycle,
  startWithIdempotency as startWithIdempotencyFromLifecycle,
  startWorkflow as startWorkflowFromLifecycle,
  type LifecycleCallbacks,
  type RecoverAllOptions,
  type StartOrSignalCallbacks,
  type StartOrSignalResult,
} from './lifecycle.ts';
import { previewFork as previewForkFromLifecycle } from './lifecycle/fork-preview.ts';
import { releaseFreshlyAcquiredResumeClaim } from './lifecycle/standalone-claim-acquire.ts';
import {
  addTags as addWorkflowTags,
  getAttributes as getWorkflowAttributes,
  list as listWorkflows,
  removeTags as removeWorkflowTags,
  setAttributes as setWorkflowAttributes,
} from './listing.ts';
import {
  defersToQueuedInlineWorkflowStart,
  hasQueuedInlineWorkflowStart,
} from './local-execution.ts';
import { nextDueAt as nextDueAtFromInternals } from './next-due-at.ts';
import { getOffloadFromInternals } from './operations-data.ts';
import { getStreamChunksFromInternals } from './operations-stream.ts';
import {
  handleTimerFired as handleTimerFiredFromInternals,
  type TimeOperationCallbacks,
} from './operations-time.ts';
import type { OwnerSideSignalPollTarget } from './owner-side-signal-poll.ts';
import type { OwnerSideUpdatePollTarget } from './owner-side-update-poll.ts';
import {
  bootstrapWorkflowLeaseOwnership,
  buildOwnerSideSignalPollTarget,
  type OwnerSideSignalPollSources,
} from './ownership-bootstrap.ts';
import { bootstrapOwnershipGates } from './ownership-mode-marker.ts';
import { processPendingUpdatesForHandlers as processPendingUpdatesForHandlersFromInternals } from './pending-updates.ts';
import { assertCompatiblePersistedDataVersion } from './persisted-data-version.ts';
import { settleInFlightPurgeWrites } from './purge-write-tracking.ts';
import { query as queryWorkflow } from './queries.ts';
import { reconfigureEngine } from './reconfigure.ts';
import {
  register as registerWorkflow,
  resolveWorkflowTypeTarget as resolveWorkflowTypeTargetFromRegistration,
  type RegistrationCallbacks,
} from './registration.ts';
import { readHandleResultCommitter, readHandleResultReplaced } from './result-committer.ts';
import {
  ensureRetentionSweepInterval,
  getRetentionOverview as getRetentionOverviewSnapshot,
  hasConfiguredRetention,
  resolveWorkflowTypeRetention,
  runRetentionSweep,
  setNextRetentionSweepAt,
} from './retention.ts';
import { reactivateOneFailedWorkflow } from './retry-failed-workflow.ts';
import {
  getReview as getReviewFromInternals,
  listReviews as listReviewsFromInternals,
  submitReview as submitReviewFromInternals,
} from './reviews.ts';
import { runConcurrencySnapshot } from './run-concurrency.ts';
import {
  skipNextScheduleOccurrence as skipNextScheduleOccurrenceFromInternals,
  triggerSchedule as triggerScheduleFromInternals,
  unskipScheduleOccurrence as unskipScheduleOccurrenceFromInternals,
} from './schedule-controls.ts';
import { ScheduleHandle } from './schedule-handle.ts';
import { listScheduleMissedFires as listScheduleMissedFiresFromInternals } from './schedule-missed-fires.ts';
import { decodeScheduleRunMetadata } from './schedule-run-metadata.ts';
import { loadScheduleState } from './schedule-state-read.ts';
import { recoverOrphanedScheduleTimers } from './schedule-timer-recovery.ts';
import {
  cancelSchedule as cancelScheduleFromInternals,
  listSchedules as listSchedulesFromInternals,
  pauseSchedule as pauseScheduleFromInternals,
  resumeSchedule as resumeScheduleFromInternals,
  schedule as scheduleFromInternals,
  toScheduleSummary,
  updateSchedule as updateScheduleFromInternals,
} from './schedules.ts';
import { assertActivitySchemas } from './schema-policy.ts';
import {
  createSecondInstanceDetectionTick,
  createSecondInstanceDetector,
} from './second-instance-detector.ts';
import {
  hasBufferedSignal as hasBufferedSignalFromInternals,
  releaseSignalWaiter,
  signal as signalWorkflow,
} from './signals.ts';
import { registerSource as registerWorkflowSource } from './source-registration.ts';
import {
  resolveWorkflowSource as resolveWorkflowSourceImpl,
  type ResolveWorkflowSourceOptions,
} from './source-resolution.ts';
import { createWorkflowSourceRuntimeState } from './source-runtime-state.ts';
import { loadWorkflowState, runSerializedWorkflowStateWrite } from './storage-io.ts';
import {
  feedOperationResult,
  getComposedWorkflowInterceptor,
  swallowPromiseRejection,
} from './strategy-helpers.ts';
import { StreamChunkAnnouncer } from './stream-chunk-announcer.ts';
import {
  isEventFromSupersededGeneration,
  isSupersededBySameIdRun,
} from './superseded-generation.ts';
import {
  cancelWorkflow as cancelWorkflowFromTermination,
  cleanupWaiters as cleanupWaitersFromTermination,
  finalizePendingTimelineEntry,
  suspendWorkflow as suspendWorkflowFromTermination,
  terminateWorkflow as terminateWorkflowFromTermination,
  timeoutWorkflow as timeoutWorkflowFromTermination,
  type TerminationCallbacks,
} from './termination.ts';
import { previewCancelWorkflow } from './termination/cancel-preview.ts';
import {
  deliverCoordinatedUpdateToWaiterIfAvailable as deliverCoordinatedUpdateToWaiterIfAvailableFromInternals,
  getUpdateResult as getUpdateResultFromInternals,
  listUpdateHistory as listUpdateHistoryFromInternals,
  submitCoordinatedUpdate as submitCoordinatedUpdateFromInternals,
  update as updateFromInternals,
  type UpdateCallbacks,
} from './updates.ts';
import { isTerminalWorkflowStatus } from './validation.ts';
import { snapshotScheduleMetadata } from './validation/schedule-options.ts';
import { coerceScheduleId } from './validation/schedule.ts';
import { confirmWakeOwnership } from './wake-ownership-guard.ts';
import type {
  WorkflowClaimHolderStatus,
  WorkflowClaimRegistry,
} from './workflow-claim-registry.ts';
import {
  replayWorkflowFeed,
  snapshotWorkflowFeedTail,
  subscribeWorkflowFeedCommits,
  type WorkflowFeedListener,
  type WorkflowFeedRecord,
  type WorkflowFeedSelector,
} from './workflow-feed.ts';
import { flushWorkflowLogs, getWorkflowLogs } from './workflow-logs.ts';

export type { WorkflowRevisionReferenceCounts } from '../catalog/index.ts';
export type {
  RevisionRealmDiagnosticsEntry,
  RevisionRealmPoolDiagnostics,
} from '../realm/revision-realm-diagnostics.ts';
export {
  ActivityReconciliationCapabilityError,
  ActivityReconciliationConflictError,
  ActivityReconciliationIndeterminateError,
} from './activity-reconciliation.ts';
export { AsyncActivityTokenNotFoundError } from './async-activity-completion.ts';
export type { PendingAsyncActivity } from './async-activity-records.ts';
export {
  getWorkflowRevisionDiagnostics,
  removeWorkflowRevision,
  type WorkflowCatalogRemovalResult,
  type WorkflowRevisionDiagnostics,
} from './catalog-removal.ts';
export {
  WeftWorkflowCheckpointConflictWarning,
  WORKFLOW_CHECKPOINT_CONFLICT_WARNING_NAME,
} from './checkpoint-conflict-error.ts';
export { UndeclaredWorkflowMessageError, type WorkflowMessageKind } from './declared-messages.ts';
export {
  DynamicWorkflowSourceUnavailableError,
  WorkflowSourceNotRegisteredError,
} from './dynamic-source-errors.ts';
export type {
  PendingTimelineEntry,
  RegistrationEntry,
  ResolvedOptions,
  TrackedWaiterKeys,
  WorkflowResultWaiter,
} from './engine-internal-types.ts';
export {
  ActivityResolutionError,
  BulkDeleteRequiresTerminalWorkflowsError,
  BulkOperationConfirmationError,
  EngineCreateNameMismatchError,
  EngineDisposalError,
  EngineDisposedError,
  ForkSourceReplacedError,
  IdempotencyKeyPurgedError,
  PersistedDataCorruptError,
  PersistedDataIncompatibleError,
  StartOrSignalConflictError,
  WorkflowAlreadyExistsError,
  WorkflowCheckpointConflictError,
  WorkflowConcurrencyLimitExceededError,
  WorkflowNotFoundError,
  WorkflowNotRegisteredError,
  WorkflowSuspendNotSupportedError,
  WorkflowTeardownPendingError,
  WorkflowTypeNotRegisteredForRecoveryError,
} from './errors.ts';
export { HANDLE_RESULT_PROMISE, WorkflowHandle } from './handles.ts';
export type { PreparedWorkflowHandle, WorkflowClaimHandle } from './handles.ts';
export { getWorkflowCatalog } from './internals.ts';
export {
  WeftWorkflowClaimLostWarning,
  WeftWorkflowWakeDiscardedWarning,
  WORKFLOW_CLAIM_LOST_WARNING_NAME,
  WORKFLOW_WAKE_DISCARDED_WARNING_NAME,
} from './lease-deposition.ts';
export type { WorkflowWakeKind } from './lease-deposition.ts';
export {
  EngineLeaseAcquisitionTimeoutError,
  EngineLeaseCorruptedError,
  EngineLeaseNotHeldError,
  OwnershipModeMismatchError,
  WorkflowClaimUnavailableError,
} from './lease-errors.ts';
export type { EngineLeaseHealth, LeaseLostReason } from './lease-health.ts';
export type { RecoverAllOptions, RecoveredWorkflowInfo } from './lifecycle.ts';
export {
  DEFAULT_WORKFLOW_CLAIM_RENEW_INTERVAL_MS,
  DEFAULT_WORKFLOW_CLAIM_TTL_MS,
} from './ownership-options.ts';
export {
  EagerRecoveryRevisionRefusedError,
  PinnedWorkflowRevisionDivergedError,
  WorkflowRevisionUnavailableError,
} from './revision-errors.ts';
export { getRevisionRealmDiagnostics } from './revision-realm-diagnostics.ts';
export { ScheduleHandle } from './schedule-handle.ts';
export { ScheduleOccurrenceNotNextError } from './schedule-occurrence-not-next-error.ts';
export { ScheduleReservedKeyError } from './schedule-reserved-key-error.ts';
export { ScheduleStaleRevisionError } from './schedule-stale-revision-error.ts';
export { DefinitionSchemaRequiredError } from './schema-policy.ts';
export type { ResolveWorkflowSourceOptions } from './source-resolution.ts';
export type { WorkflowClaimHolderStatus } from './workflow-claim-registry.ts';
export type {
  WorkflowFeedListener,
  WorkflowFeedRecord,
  WorkflowFeedSelector,
} from './workflow-feed.ts';

// Public type definitions and runtime helpers used by the Engine class were
// extracted to sibling modules to keep this file under the lint threshold.
// They are re-exported here to preserve the public API surface.
export type { EngineCreateOptions } from './engine-create-types.ts';
export {
  clearEngineLeakWarningTokenForTesting,
  getEngineLeakCollectionCountForTesting,
  hasEngineLeakWarningTokenForTesting,
  setEngineLeakWarningOverrideForTesting,
  setNextEngineLeakWarningTokenForTesting,
  shouldEmitEngineLeakWarningForTesting,
} from './engine-leak-warnings.ts';
export type { EngineStateNamespace } from './engine-state-namespace.ts';
export type {
  ActivateWorkflowRevisionOptions,
  EngineWorkflowsNamespace,
} from './engine-workflows-namespace.ts';
export { assertCompatiblePersistedDataVersion };

export const ENGINE_PARKED_WORKFLOW_COUNT_FOR_TESTING = Symbol(
  'engineParkedWorkflowCountForTesting',
);
export const ENGINE_SIGNAL_WAITER_COUNT_FOR_TESTING = Symbol('engineSignalWaiterCountForTesting');
export const ENGINE_SLEEP_RESOLVER_COUNT_FOR_TESTING = Symbol('engineSleepResolverCountForTesting');
export const ENGINE_WAIT_FOR_SLEEP_RESOLVER_FOR_TESTING = Symbol(
  'engineWaitForSleepResolverForTesting',
);
export const ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING = Symbol(
  'engineWaitForSignalWaiterForTesting',
);
export const ENGINE_WAIT_FOR_PARKED_WORKFLOW_FOR_TESTING = Symbol(
  'engineWaitForParkedWorkflowForTesting',
);
export const ENGINE_SET_WORKER_TURN_TIMEOUT_RESOLVER_FOR_TESTING = Symbol(
  'engineSetWorkerTurnTimeoutResolverForTesting',
);

/**
 * Bound for `ENGINE_WAIT_FOR_SLEEP_RESOLVER_FOR_TESTING`.
 *
 * The only production-adjacent consumer awaits that hook inside the
 * `weft:test:periodic-sync` Service Worker message handler in
 * service-worker-browser.test.ts, and that file bounds each message round trip
 * at 5s (`sendWorkerMessage`), each phase at 15s or whatever remains of the
 * test budget, and each test at 30s. This bound has to be strictly tighter than
 * the innermost of those — at 5s it would tie with the message bound and the
 * generic "Service Worker message timed out" could win the race, hiding the
 * diagnostic this bound exists to produce. 3s expires first, and the handler
 * posts the rejection back over the port so the workflow-naming error is what
 * reaches CI.
 *
 * The ordering holds whenever the phase bound is the 15s ceiling. It cannot
 * hold once a test has burned all but a few seconds of its 30s budget, because
 * no inner window survives an outer bound shorter than itself. That case is
 * reported rather than papered over: the phase error says the bound was
 * shortened by the remaining budget and that a nested timeout may have been
 * preempted, which points at the earlier phases that actually consumed it.
 */
export const SLEEP_RESOLVER_READY_WAIT_TIMEOUT_MS_FOR_TESTING = 3_000;

/**
 * The `name` of the `process` warning emitted when a lease-owning engine is
 * disposed through the synchronous `[Symbol.dispose]()` path. Sync disposal can
 * only fire the lease release in the background; use `await engine.shutdown()`,
 * `await using`, or `await engine[Symbol.asyncDispose]()` when prompt rolling
 * deploy handoff matters.
 *
 * @example
 * ```ts
 * import { ENGINE_LEASE_SYNCHRONOUS_DISPOSE_WARNING_NAME } from '@lostgradient/weft';
 *
 * process.on('warning', (warning) => {
 *   if (warning.name === ENGINE_LEASE_SYNCHRONOUS_DISPOSE_WARNING_NAME) {
 *     // Alert on shutdown paths that can make lease handoff wait for leaseTtl.
 *   }
 * });
 * ```
 */
export const ENGINE_LEASE_SYNCHRONOUS_DISPOSE_WARNING_NAME =
  'WeftEngineLeaseSynchronousDisposeWarning';

export { ENGINE_LEASE_LOST_WARNING_NAME };

function scheduleDefinitionFromInternals(
  internals: EngineInternals,
  definition: ScheduleDefinition,
): Promise<ScheduleHandle> {
  const workflowType =
    typeof definition.workflow === 'string' ? definition.workflow : definition.workflow.name;
  const definitionSpec: ScheduleSpec =
    definition.every !== undefined ? { every: definition.every } : { cron: definition.cron ?? '' };
  return scheduleFromInternals(internals, workflowType, definition.input, definitionSpec, {
    ...(definition.id !== undefined && { id: definition.id }),
    ...(definition.description !== undefined && { description: definition.description }),
    ...(definition.overlapPolicy !== undefined && { overlap: definition.overlapPolicy }),
    ...(definition.backfill !== undefined && { backfill: definition.backfill }),
    ...(definition.jitter !== undefined && { jitter: definition.jitter }),
    ...(definition.timeZone !== undefined && { timeZone: definition.timeZone }),
    ...(definition.revisionPolicy !== undefined && { revisionPolicy: definition.revisionPolicy }),
  });
}

/**
 * Durable execution engine.
 *
 * Register workflow and activity definitions with {@link Engine.register},
 * start workflows with {@link Engine.start},
 * and observe or cancel them via the returned {@link WorkflowHandle}. Each
 * workflow is a generator that yields to a {@link Context}; the engine
 * persists a checkpoint at every yield so the workflow survives crashes,
 * restarts, and worker reassignment without losing progress.
 *
 * The default type parameters preserve the module-augmentation registry
 * model. Use `new Engine<{}, {}>()` when you want an engine-local registry
 * that only accepts definitions added through `register`.
 *
 * @example Run a workflow with an activity
 * ```ts
 * import { workflow, activity, Engine, type Context, type WorkflowContext } from '@lostgradient/weft';
 * const fetchUser = activity({
 *   name: 'fetchUser',
 *   execute: async (input: unknown) => ({ name: 'Alice' }),
 * });
 * const engine = new Engine();
 * engine.register(
 *   workflow({ name: 'greet' }).execute(async function* (ctx: WorkflowContext, input: unknown) {
 *     const user = yield* ctx.run(fetchUser, input);
 *     return `Hello, ${user.name}`;
 *   }),
 * );
 * const handle = await engine.start('greet', 'user-1');
 * void handle;
 * ```
 *
 * @example With a SQLite backend
 * ```ts
 * import { Engine } from '@lostgradient/weft';
 * import { BunSQLiteStorage } from '@lostgradient/storage-bun-sqlite';
 * await using storage = new BunSQLiteStorage('./weft.db');
 * await using engine = new Engine({ storage });
 * await engine.recoverAll();
 * void engine;
 * ```
 */
export class Engine<
  TWorkflows extends object = DefaultWorkflowRegistry,
  TActivities extends object = DefaultActivityTypes,
>
  extends EventTarget
  implements Disposable, AsyncDisposable, TypedEventTarget<WeftEventMap>
{
  #asyncDisposeResult: Promise<boolean> | null = null;
  #shutdownResult: Promise<boolean> | null = null;
  #synchronousDisposeResult: Promise<boolean> | null = null;
  #reservedStartClaims = new Set<string>();

  /**
   * Construct and register an engine in one step. Activities are registered
   * before workflows. Recovery runs by default after all definitions are
   * installed; pass `recover: false` to opt out.
   *
   * @example
   * ```ts
   * import { activity, Engine, workflow } from '@lostgradient/weft';
   *
   * const greet = activity({ name: 'greet', execute: async (name: string) => `Hi ${name}` });
   * const welcome = workflow({ name: 'welcome' }).execute(async function* (ctx, input: string) {
   *   return yield* ctx.run(greet, input);
   * });
   *
   * const engine = await Engine.create({
   *   activities: { greet },
   *   workflows: { welcome },
   * });
   * void engine;
   * ```
   */
  static create(
    options: EngineCreateOptions<EmptyWorkflowDefinitions, EmptyActivityDefinitions> & {
      activities?: undefined;
      workflows?: undefined;
    },
  ): Promise<Engine>;
  static create<TWorkflowDefinitions extends Record<string, AnyWorkflowDefinition>>(
    options: EngineCreateOptions<TWorkflowDefinitions, EmptyActivityDefinitions> & {
      activities?: undefined;
      workflows: TWorkflowDefinitions;
    },
  ): Promise<Engine<EngineCreateWorkflowRegistry<TWorkflowDefinitions>>>;
  static create<TActivityDefinitions extends Record<string, AnyActivityDefinition>>(
    options: EngineCreateOptions<EmptyWorkflowDefinitions, TActivityDefinitions> & {
      activities: TActivityDefinitions;
      workflows?: undefined;
    },
  ): Promise<Engine<DefaultWorkflowRegistry, InferActivityEntries<TActivityDefinitions>>>;
  static create<
    TWorkflowDefinitions extends Record<string, AnyWorkflowDefinition>,
    TActivityDefinitions extends Record<string, AnyActivityDefinition>,
  >(
    options: EngineCreateOptions<TWorkflowDefinitions, TActivityDefinitions> & {
      activities: TActivityDefinitions;
      workflows: TWorkflowDefinitions;
    },
  ): Promise<
    Engine<
      EngineCreateWorkflowRegistry<TWorkflowDefinitions>,
      InferActivityEntries<TActivityDefinitions>
    >
  >;
  static async create(options: EngineCreateRuntimeOptions): Promise<unknown> {
    validateEngineCreateBackgroundTaskOptions(options);
    const engine = new Engine<object, object>(options);
    getInternals(engine).onRecoveredWorkflowHook = options.onRecoveredWorkflow;

    try {
      await assertCompatiblePersistedDataVersion(getInternals(engine).storage);
      for (const [name, definition] of definitionEntries(options.activities)) {
        if (name !== definition.name) {
          throw new EngineCreateNameMismatchError('activity', name, definition.name);
        }
        engine.#registerActivityDefinition(definition);
      }

      for (const [name, definition] of definitionEntries(options.workflows)) {
        if (name !== definition.name) {
          throw new EngineCreateNameMismatchError('workflow', name, definition.name);
        }
        engine.register(definition);
      }

      // Run the `ownership: 'workflow-lease'` construction-time gates (Gate 1
      // storage capability, Gate 2 ownership-mode marker) and construct this
      // engine's claim registry/renewal task BEFORE recovery, the scheduler,
      // or any claim acquisition — ADR 0002's boot-gate ordering. A no-op for
      // every other `ownership` posture.
      await engine.#bootstrapOwnershipIfConfigured();

      // Acquire single-writer ownership BEFORE recovery so a rolling deploy is a
      // clean handoff: the incoming instance parks here until the outgoing one
      // releases (or its lease expires), and only then recovers. On the try's
      // failure path the asyncDispose below releases the lease. Throws
      // EngineLeaseAcquisitionTimeoutError if the lease cannot be acquired in time.
      await engine.#acquireLeaseIfConfigured();

      // Restore the durable workflow catalog and drain every registration
      // above into it BEFORE recovery or any new start — but only after the
      // ownership gates and lease acquisition above, so a Gate 1/Gate 2
      // failure (or a lost lease-acquisition race) still rejects construction
      // before ANY storage scan, catalog included — see
      // `workflow-lease-ownership.test.ts`'s "recovery never scans storage"
      // invariant, which this ordering preserves.
      if (!isWorkflowCatalogReady(engine as Engine)) {
        await ensureWorkflowCatalogReady(engine as Engine);
      }

      if (options.recover !== false) {
        await engine.recoverAll(
          options.acknowledgeUnknownWorkflowTypes !== undefined
            ? { acknowledgeUnknownWorkflowTypes: options.acknowledgeUnknownWorkflowTypes }
            : {},
        );
      }
      // Start polling so durable timers fire for long-lived in-process engines
      // (#586, #590). This is independent of `recover`: the flag controls who
      // drives `recoverAll`, not whether timers should fire. Defaults to
      // `recover !== false`, so the existing behavior is preserved — but a
      // `recover: false` host that owns its own recovery can arm the poller with
      // `startScheduler: true`, and tests / `ScopedStorage` engines that tick the
      // scheduler deterministically can keep it stopped with `startScheduler: false`.
      const shouldStartScheduler = shouldStartEngineScheduler(
        options,
        getInternals(engine).options.backgroundTaskMode,
      );
      if (shouldStartScheduler) {
        getInternals(engine).scheduler.start();
      }
    } catch (error) {
      // Constructor side effects (broadcast channel, scheduler, dispatchers,
      // alert manager) are alive even when registration or recovery fails.
      // Dispose before propagating so callers don't have to recover from a
      // half-booted engine they never received a reference to.
      await engine[Symbol.asyncDispose]();
      throw error;
    }

    return engine;
  }

  constructor(options?: EngineConstructorOptions<WorkflowServicesUnion<TWorkflows>>) {
    super();
    initializeInternals(this);
    getInternals(this).registrations = new Map();
    getInternals(this).workflowTypesByHandler = new WeakMap();
    const storage = resolveEngineStorage(options);
    const getNow = options?.getNow ?? Date.now;
    const resolvedOptions = {
      ...resolveEngineOptions(storage, options, getNow),
      generateWorkflowId: options?.generateWorkflowId,
    };
    const strategyBundle = createExecutionStrategyBundle({
      options,
      getNow,
      maxNestingDepth: resolvedOptions.maxNestingDepth,
      development: resolvedOptions.development,
      broadcastEvents: resolvedOptions.broadcastEvents,
      // Falls back to the EXACT `(type, revision)` this workflowId's own
      // instance is pinned to (WFT-19, via `workflowTypeByWorkflowId` —
      // already populated by `startWorkflowExecution()` before the inline
      // strategy's `startWorkflow()` ever calls this) when `type` has no
      // eager registration — the execution strategy's own launch path,
      // separate from `startWorkflow()`'s own (already-awaited)
      // `resolveExecutableRegistration()` call, which does not itself write
      // to `internals.registrations`. By the time this runs the source has
      // already resolved (`startWorkflow()` awaited it before ever reaching
      // the strategy), so this stays a synchronous, no-resolve lookup —
      // never a fresh loader invocation.
      getRegistration: (workflowType, workflowId) =>
        getResolvedDynamicRegistration(
          getInternals(this),
          workflowType,
          getInternals(this).workflowTypeByWorkflowId.get(workflowId)?.revision,
        ),
      listRegisteredWorkflowTypes: () =>
        new Set([
          ...getInternals(this).registrations.keys(),
          ...getInternals(this).sources.lastResolvedRevisionByName.keys(),
        ]).values(),
      getComposedWorkflowInterceptor: () => getComposedWorkflowInterceptor(getInternals(this)),
      resolveWorkflowType: this.#resolveWorkflowTypeTarget.bind(this),
      registerCancelHandler: (workflowId, handler) =>
        registerCancelHandler(getInternals(this), workflowId, handler),
      recordFinalizerState: (workflowId, value) =>
        recordFinalizerState(getInternals(this), workflowId, value),
      getWorkflowServices: (workflowId) => getInternals(this).workflowServices.get(workflowId),
      // Capture the resolved-options local, not `getInternals(this).options` (assigned
      // later in this constructor): the worker path resolves the sink eagerly during
      // bundle construction, before that field is set. `onLog` has no setter, so the
      // captured value never goes stale; it is the same object stored on internals. (#529)
      getLogSink: () => resolvedOptions.onLog ?? undefined,
      // Realm mode only (COR-249's engine integration): a recovery re-launch
      // omits `startWorkflow()`'s own `revision` parameter, so the strategy
      // falls back to this durable, per-instance pin — already populated by
      // every launch path (fresh start, fork, and recovery relaunch) before
      // `strategy.startWorkflow()` is ever called.
      getWorkflowRevisionPin: (workflowId) =>
        getInternals(this).workflowTypeByWorkflowId.get(workflowId)?.revision,
    });
    getInternals(this).storage = storage;
    getInternals(this).abortController = new AbortController();
    getInternals(this).disposed = false;
    getInternals(this).handleCache = new Map();
    getInternals(this).resultResolvers = new Map();
    getInternals(this).signalWaiters = new Map();
    getInternals(this).signalWaitersByWorkflow = new Map();
    getInternals(this).conditionWaiters = new Map();
    getInternals(this).updateWaiters = new Map();
    getInternals(this).updateWaitersByWorkflow = new Map();
    getInternals(this).sleepResolvers = new Map();
    getInternals(this).sleepResolversByWorkflow = new Map();
    getInternals(this).sleepResolverReadyWaitersForTesting = new Map();
    getInternals(this).signalWaiterReadyWaitersForTesting = new Map();
    getInternals(this).parkedWorkflowReadyWaitersForTesting = new Map();
    getInternals(this).sleepTimerAcknowledgementWaiters = new Map();
    getInternals(this).durableInlineOperations = new Map();
    getInternals(this).resumesAwaitingAdoption = new Map();
    getInternals(this).sleepTimersFiredWithoutResolver = new Map();
    getInternals(this).sleepTimerTokensFiredWithoutResolver = new Map();
    getInternals(this).interceptors = resolveEngineInterceptors(options);
    getInternals(this).composedWorkflowInterceptor = undefined;
    getInternals(this).composedActivityInterceptor = undefined;
    getInternals(this).updateCoordinator = new UpdateCoordinator(storage, getNow);
    getInternals(this).activityRegistry = new ActivityRegistry();
    getInternals(this).activityRegistriesByWorkflow = new Map();
    getInternals(this).workflowDefinitionsByName = new Map();
    getInternals(this).workflowTypeByWorkflowId = new Map();
    getInternals(this).activityWorkerDispatcher = null;
    getInternals(this).checkpoints = new Map();
    getInternals(this).broadcastChannel = null;
    getInternals(this).pendingNestingDepth = undefined;
    getInternals(this).pendingParentHeaders = undefined;
    getInternals(this).pendingExecutionStateOwnerId = undefined;
    getInternals(this).pendingParentWorkflowId = undefined;
    getInternals(this).pendingParentWorkflowExecutionToken = undefined;
    getInternals(this).workflowNestingDepths = new Map();
    getInternals(this).workflowHeaders = new Map();
    getInternals(this).workflowStateWriteChains = new Map();
    getInternals(this).scheduleStateOperationChains = new Map();
    getInternals(this).finalizationRegistry = new FinalizationRegistry<string>(
      createHandleCacheFinalizer(getInternals(this).handleCache),
    );
    getInternals(this).options = resolvedOptions;
    getInternals(this).scheduler = new Scheduler({
      storage,
      onTimerFired: (entry) =>
        handleTimerFiredFromInternals(
          getInternals(this),
          entry,
          this.#createTimeOperationCallbacks(),
        ),
      pollIntervalMs: resolvedOptions.schedulerPollIntervalMs,
      getNow,
      // Fence the fired-timer delete on the lease epoch (#563) so a deposed
      // engine cannot drop a timer while its callback's fenced reschedule/clear
      // was rejected. Empty base conditions: the only guard is the epoch fence,
      // so under single-engine ownership this commits like the unfenced default.
      // Engine-scoped: one tick's cleanup batch can span fired timers from
      // MANY distinct workflows (deadline, delayed-start, schedule, terminal
      // cleanup, teardown), so there is no single workflowId to fence against.
      commitTimerCleanup: (operations) =>
        commitFencedEngineWrite(
          getInternals(this),
          null,
          operations,
          [],
          () => new Error('Timer cleanup lost its fenced CAS race'),
        ),
    });
    getInternals(this).strategy = strategyBundle.strategy;
    getInternals(this).inlineStrategy = strategyBundle.inlineStrategy;
    if (strategyBundle.revisionRealmRegistry) {
      const revisionRealmRegistry = strategyBundle.revisionRealmRegistry;
      getInternals(this).revisionRealmRegistry = revisionRealmRegistry;
      // "Activation routes new starts only to the newly active revision; a
      // run pinned to an older revision keeps executing in that revision's
      // realm" (COR-249/ADR 0004) — wired from the REAL catalog events
      // `activateCatalogRevisionCandidate()` dispatches, never a synthetic
      // or synchronous call, so this only ever reflects a durably applied
      // activation.
      this.addEventListener(WorkflowRevisionDrainingEvent.type, (event) => {
        revisionRealmRegistry.markInactive(event.workflowType, event.revision);
      });
      this.addEventListener(WorkflowRevisionActivatedEvent.type, (event) => {
        revisionRealmRegistry.markActive(event.workflowType, event.revision);
      });
      revisionRealmRegistry.onRealmStateChanged((change) => {
        this.dispatchEvent(
          new RealmStateChangedEvent(
            change.realmId,
            change.revision,
            change.state,
            change.restartCount,
          ),
        );
      });
    }
    getInternals(this).queuedInlineWorkflowStarts = [];
    getInternals(this).queuedInlineWorkflowStartFlushScheduled = false;
    const weakEngine = new WeakRef(this);
    // COR-74: 'manual' scheduling never constructs this channel — a queued
    // start is only advanced via an explicit `flushInlineLaunches()` call.
    const queuedInlineWorkflowStartChannel =
      strategyBundle.inlineStrategy !== null &&
      resolvedOptions.inlineLaunchSchedulingMode === 'event-loop'
        ? new MessageChannel()
        : null;
    getInternals(this).queuedInlineWorkflowStartChannel = queuedInlineWorkflowStartChannel;
    if (queuedInlineWorkflowStartChannel !== null) {
      queuedInlineWorkflowStartChannel.port1.onmessage = createQueuedInlineWorkflowStartHandler(
        weakEngine,
        queuedInlineWorkflowStartChannel,
      );
    }
    getInternals(this).heartbeatDetails = new Map();
    getInternals(this).lastHeartbeatDetailsByStep = new Map();
    getInternals(this).workflowServices = new Map();
    getInternals(this).pendingAsyncActivities = new Map();
    getInternals(this).pendingAsyncActivityResolutions = new Map();
    getInternals(this).pendingStarts = new Set();
    getInternals(this).pendingScheduleCreations = new Set();
    getInternals(this).workflowsNeedingTerminalCleanup = new Set();
    getInternals(this).reviewCoordinator = new ReviewCoordinator(storage, getNow);
    getInternals(this).reviewWaiters = new Map();
    getInternals(this).reviewWaitersByWorkflow = new Map();
    getInternals(this).reviewEscalationHandlers = new Map();
    getInternals(this).workflowReviewIds = new Map();
    getInternals(this).parkedInlineWorkflows = new Set();
    getInternals(this).terminalizingWorkflows = new Set();
    getInternals(this).deliveredPendingUpdateIds = new Map();
    getInternals(this).onRecoveredWorkflowHook = undefined;
    getInternals(this).cancelHandlersByWorkflow = new Map();
    getInternals(this).reviewTimerIds = new Map();
    getInternals(this).pendingWebhooks = new Set();
    getInternals(this).pendingResultPollTimers = new Set();
    getInternals(this).streamChunkAnnouncer = new StreamChunkAnnouncer(
      (event) => this.dispatchEvent(event),
      (workflowId, workflowExecutionToken) =>
        isSupersededBySameIdRun(getInternals(this), workflowId, workflowExecutionToken),
    );
    getInternals(this).pendingTimelineEntries = new Map();
    getInternals(this).pendingAtomicWorkflowCommitSideEffects = new Map();
    getInternals(this).pendingOperationAtomicWorkflowCommitSideEffects = new Map();
    getInternals(this).cleanupIntervalDisposalTracker = null;
    const cleanupIntervalDisposalTracker: EngineCleanupIntervalDisposalTracker = {
      disposed: false,
      cleanupInterval: null,
      secondInstanceDetectionInterval: null,
      storageSizeReportInterval: null,
      testToken: consumeNextEngineLeakWarningTokenForTesting(),
    };
    const cleanupInterval =
      resolvedOptions.backgroundTaskMode === 'automatic'
        ? setInterval(createCleanupIntervalTick(weakEngine, cleanupIntervalDisposalTracker), 60_000)
        : null;
    cleanupIntervalDisposalTracker.cleanupInterval = cleanupInterval;
    getInternals(this).cleanupInterval = cleanupInterval;
    getInternals(this).cleanupIntervalDisposalTracker = cleanupIntervalDisposalTracker;
    const storageSizeReportInterval =
      resolvedOptions.backgroundTaskMode === 'automatic' &&
      resolvedOptions.storageSizeReportIntervalMs > 0 &&
      typeof storage.sizeBytes === 'function'
        ? setInterval(
            createStorageSizeReportTick(weakEngine, cleanupIntervalDisposalTracker),
            resolvedOptions.storageSizeReportIntervalMs,
          )
        : null;
    cleanupIntervalDisposalTracker.storageSizeReportInterval = storageSizeReportInterval;
    getInternals(this).storageSizeReportInterval = storageSizeReportInterval;
    engineCleanupIntervalFinalizer.register(
      this,
      cleanupIntervalDisposalTracker,
      cleanupIntervalDisposalTracker,
    );
    getInternals(this).retentionSweepInterval = null;
    getInternals(this).retentionSweepInFlight = null;
    getInternals(this).inFlightPurgeWrites = new Set();
    getInternals(this).inFlightOperations = new Map();
    getInternals(this).pendingTerminalSettlements = new Set();
    getInternals(this).nextRetentionSweepAt = null;
    getInternals(this).secondInstanceDetectionInterval = null;
    getInternals(this).secondInstanceDetector = null;
    getInternals(this).leaseManager = null;
    // Populated by `#bootstrapOwnershipIfConfigured` for `ownership:
    // 'workflow-lease'` (Gate 1/Gate 2, then the claim registry and its renewal
    // task). Folding `acquire()` into start/resume/delayed-start-fire is a
    // later, separate stage — `commitFencedEngineWrite` already reads this
    // field for every workflow-scoped write regardless.
    getInternals(this).workflowClaimRegistry = null;
    getInternals(this).workflowClaimRenewalTask = null;
    getInternals(this).workflowClaimMetrics = null;
    getInternals(this).inFlightLeaseAcquire = null;
    getInternals(this).inFlightOwnershipBootstrap = null;
    getInternals(this).deposed = false;
    getInternals(this).tearDownAfterDeposition = (): void => {
      this.#disposeAfterDeposition();
    };
    getInternals(this).eventLogHeads = new Map();
    getInternals(this).workflowFeedListeners = new Map();
    getInternals(this).workflowVersionTuples = new Map();
    getInternals(this).workflowVisibilityWatermark = undefined;
    getInternals(this).workflowVisibilityWatermarkExpiresAt = undefined;
    getInternals(this).workflowVisibilityMaintenance = undefined;
    getInternals(this).workflowVisibilityMaintenanceRefresh = undefined;
    getInternals(this).activityWorkerDispatcher = createActivityWorkerDispatcher(
      options?.activityExecution,
    );
    getInternals(this).remoteActivityBroker = createRemoteActivityBroker(
      options?.activityExecution,
      getInternals(this).storage,
      (operationId, workflowId, queue) => {
        this.dispatchEvent(new RemoteActivityQueuedEvent(operationId, workflowId, queue));
      },
    );
    getInternals(this).strategy.onMessage(this.#handleStrategyMessage.bind(this));
    getInternals(this).alertManager = options?.alerts
      ? new AlertManager(
          this,
          options.alerts,
          getNow,
          resolvedOptions.backgroundTaskMode === 'automatic',
        )
      : null;
    getInternals(this).workflowCatalog = null;
    getInternals(this).workflowRefreshCoordinator = null;
    getInternals(this).pendingCatalogInstalls = [];
    getInternals(this).catalogRestored = false;
    getInternals(this).catalogDrainPromise = null;
    getInternals(this).registeredCatalogRevisions = new Map();
    getInternals(this).inFlightStartsByRevision = new Map();
    getInternals(this).sources = createWorkflowSourceRuntimeState();
    this.#ensureRetentionSweepInterval();
    this.#startSecondInstanceDetection();
  }

  override addEventListener<K extends Extract<keyof WeftEventMap, string>>(
    type: K,
    listener: (event: WeftEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    super.addEventListener(type, listener, options);
  }

  override removeEventListener<K extends Extract<keyof WeftEventMap, string>>(
    type: K,
    listener: (event: WeftEventMap[K]) => void,
    options?: boolean | EventListenerOptions,
  ): void;
  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void;
  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    super.removeEventListener(type, listener, options);
  }

  /**
   * Dispatch an event to the engine's listeners, then forward it to the cached
   * {@link WorkflowHandle} of the workflow it names, so `handle.addEventListener`
   * and `for await (const event of handle)` observe the same workflow-scoped
   * events (`signal:waiting`, `signal:received`, `activity:*`, and the rest) that
   * engine listeners and the fleet feed see, in dispatch order. Terminal and
   * `workflow:suspended` events are forwarded by termination itself; events
   * without a `workflowId` stay on the engine.
   *
   * An event its emitter tagged with a run's execution token is dropped
   * before any of that when a `start-new` replacement has since taken over
   * the id (COR-1608): neither engine listeners, the replacement's handle,
   * nor the server watch channel built on engine listeners observe a
   * superseded generation's late events. A dropped event reports `true`, as
   * an uncancelled dispatch does.
   */
  override dispatchEvent(event: Event): boolean {
    const internals = peekInternals(this);
    if (internals && isEventFromSupersededGeneration(internals, event)) return true;
    const result = super.dispatchEvent(event);
    if (internals) forwardWorkflowEventToHandle(internals, event);
    return result;
  }

  /**
   * Start the best-effort second-instance liveness detector when enabled. The
   * engine owns the interval so disposal clears it through the same path as the
   * other engine intervals (no leak warning). A `WeakRef` keeps the interval from
   * pinning the engine alive past garbage collection. On a GC-without-dispose the
   * interval is cleared two ways: the tick self-clears on its first post-GC fire
   * (prompt, via the tracker handle) and the shared finalizer clears it on
   * collection (backstop). Mirrors the cleanup-interval lifecycle exactly.
   */
  /**
   * Acquire the ownership lease when `ownership: 'lease'` is configured, then start
   * renewing it. No-op for the default `'none'` posture. Requires the storage
   * `conditionalBatch` capability (every durable recovery backend provides it);
   * fails fast with a clear diagnostic otherwise. Called by {@link Engine.create}
   * before recovery; the lease is released on dispose.
   *
   * In Step 1, losing the lease while running emits a process warning — the lease
   * is deploy ergonomics, not yet a correctness backstop (epoch fencing of durable
   * writes is the follow-on that makes loss enforceable).
   */
  async #acquireLeaseIfConfigured(): Promise<void> {
    const internals = getInternals(this);
    if (internals.options.ownershipMode !== 'lease') return;
    // Never start (or report success for) an acquire on a disposed engine: that is
    // the contract `recoverAll` relies on — `await` resolves ONLY when the lease is
    // actually held right now, otherwise it throws.
    if (internals.disposed) throw new EngineDisposedError();
    // Idempotent across the concurrent `Engine.create` + `recoverAll` (and repeated
    // `recoverAll`) callers. The genuine "lease held" signal is the in-flight
    // acquisition promise, NOT `leaseManager` (which is published before `acquire()`
    // resolves so disposal can reach `stop()`). A second caller that observes only
    // `leaseManager` set could proceed into recovery before the lease is truly held —
    // so when an acquire is in flight, await IT, then return. Once it has settled and
    // the manager is live, the lease is held and we can short-circuit.
    if (internals.inFlightLeaseAcquire !== null) {
      await internals.inFlightLeaseAcquire;
      return;
    }
    if (internals.leaseManager !== null) return;
    requireStorageCapability(internals.storage, 'conditionalBatch', "ownership: 'lease'");
    const manager = createLeaseManager({
      storage: internals.storage,
      holderId: crypto.randomUUID(),
      getNow: internals.options.getNow,
      ttlMs: internals.options.leaseTtlMs,
      renewIntervalMs: internals.options.leaseRenewIntervalMs,
      waitTimeoutMs: internals.options.leaseWaitTimeoutMs,
      onLeaseLost: (reason: LeaseLostReason) => {
        if (reason === 'deposed') {
          // A successor stole the lease out from under an otherwise-idle engine.
          // Step 2 halts: set the deposed flag, warn, and tear down so the engine
          // stops promptly instead of lingering until its next fenced write fails.
          // `handleDeposition` also announces the status change.
          handleDeposition(internals);
          return;
        }
        // 'renewal-unconfirmable': a transient storage error left the holder
        // unable to prove it still holds. This is NOT a confirmed deposition —
        // halting on a momentary storage blip would be a self-inflicted outage —
        // so warn only. If the holder really was deposed, the next fenced write
        // (or a later renewal) detects it and halts then.
        process.emitWarning(
          'engine ownership lease renewal could not be confirmed (transient storage error); ' +
            'another instance may take over if this persists. Weft supports one engine process ' +
            'per store — keep infrastructure-level single-instance enforcement in place.',
          ENGINE_LEASE_LOST_WARNING_NAME,
        );
        dispatchLeaseHealthIfChanged(internals);
      },
      // A renewal that settles can move the status without a loss callback: a lease that
      // expired between ticks reads `contested` until the next renewal succeeds.
      onRenewalSettled: () => {
        dispatchLeaseHealthIfChanged(internals);
      },
    });
    // Assign the manager BEFORE awaiting acquire(), so a concurrent disposal that
    // races a parked acquire can still see it: disposeEngine() stops the manager,
    // and the parked acquire's wait loop exits on its `stopped` check. The lease
    // lifecycle is a small state machine; each transition is handled explicitly:
    //
    //   uninitialized → acquiring : assign manager, set inFlightLeaseAcquire
    //   acquiring (acquire throws) : null the manager → a later recoverAll() retries
    //                               (not stuck on the idempotency guard)
    //   acquiring → disposed       : release the holder we may have just taken and
    //                               do NOT startRenewal on a dead engine
    //   acquiring → acquired       : startRenewal
    //
    // Disposal awaits `inFlightLeaseAcquire` so an acquire that commits a holder in
    // the same tick disposal runs is released before asyncDispose resolves (clean
    // handoff), rather than leaking a holder + heartbeat until TTL.
    internals.leaseManager = manager;
    const acquisition = (async () => {
      try {
        await manager.acquire();
      } catch (error) {
        // Nothing durable was taken (acquire is commit-or-throw). Detach so the
        // idempotency guard does not skip a later retry.
        if (internals.leaseManager === manager) internals.leaseManager = null;
        throw error;
      }
      if (internals.disposed) {
        // Disposal raced this parked acquire. We may have just committed a holder;
        // release it, stay detached, and THROW — never renew on a disposed engine,
        // and never let the caller (recoverAll / Engine.create) treat this as a
        // held lease and proceed into recovery. The throw is the contract: `await`
        // resolves only when the lease is genuinely held.
        const releaseResult = manager.release();
        this.#synchronousDisposeResult = releaseResult;
        await releaseResult;
        if (internals.leaseManager === manager) internals.leaseManager = null;
        throw new EngineDisposedError();
      }
      dispatchLeaseHealthIfChanged(internals);
      manager.startRenewal();
    })();
    internals.inFlightLeaseAcquire = acquisition;
    try {
      await acquisition;
    } finally {
      if (internals.inFlightLeaseAcquire === acquisition) {
        internals.inFlightLeaseAcquire = null;
      }
    }
  }

  /**
   * Run the `ownership: 'workflow-lease'` construction-time bootstrap (ADR
   * 0002 § Construction-time capability gates): Gate 1 (storage capability),
   * Gate 2 (the store-wide ownership-mode marker), then construct this
   * engine's `WorkflowClaimRegistry` and claim-renewal task. No-op for
   * `'none'`/`'lease'` — `'lease'` keeps its own, separate, unchanged
   * `#acquireLeaseIfConfigured` gate. Called before `recoverAll()`, before the
   * scheduler starts, and at the top of `runMaintenance()` — no claim
   * acquisition, recovery scan, or scheduler/renewal poll may proceed until
   * this has completed successfully.
   *
   * Idempotent across concurrent `Engine.create` + `recoverAll` (and repeated
   * `recoverAll`/`runMaintenance`) callers, mirroring
   * `#acquireLeaseIfConfigured`'s shape: the in-flight bootstrap promise (not
   * `workflowClaimRegistry`, which is only assigned on success) is the genuine
   * "bootstrap in progress" signal a second concurrent caller awaits. Unlike
   * the lease path, nothing here needs an "assign before await" trick — Gate
   * 2's marker CAS is a store-wide stamp with no per-engine handle to release
   * on a disposal race, so there is nothing durable to leak by waiting until
   * the gates fully resolve before touching `internals` at all.
   */
  async #bootstrapOwnershipIfConfigured(): Promise<void> {
    const internals = getInternals(this);
    const ownershipMode = internals.options.ownershipMode;
    if (ownershipMode === 'none') return;
    if (internals.disposed) throw new EngineDisposedError();
    if (ownershipMode === 'lease') {
      // A global-lease engine runs the same two gates and stamps the same
      // store-wide marker. Without this, the marker would only ever be written
      // by `workflow-lease` engines, so Gate 2's cross-MODE exclusivity — the
      // whole reason the marker exists — would not hold against a `'lease'`
      // engine sharing the store, which is exactly the mixed-mode hazard the
      // ADR names. It runs before lease acquisition, so a capability or mode
      // mismatch fails construction before any lease is taken.
      await bootstrapOwnershipGates({
        storage: internals.storage,
        ownershipMode,
        getNow: internals.options.getNow,
      });
      return;
    }
    if (internals.inFlightOwnershipBootstrap !== null) {
      await internals.inFlightOwnershipBootstrap;
      return;
    }
    if (internals.workflowClaimRegistry !== null) return;
    const bootstrap = (async () => {
      const result = await bootstrapWorkflowLeaseOwnership({
        storage: internals.storage,
        getNow: internals.options.getNow,
        claimTtlMs: internals.options.workflowClaimTtlMs,
        claimRenewIntervalMs: internals.options.workflowClaimRenewIntervalMs,
        // In a fleet whose engines register different workflow subsets, an
        // engine that cannot execute a candidate's type must never win its
        // claim — `onReclaimed` below would deterministically throw on every
        // redrive attempt, and a failed drive is retried in place rather than
        // released, permanently stranding the workflow away from a capable
        // engine. Source+revision-aware (WFT-19, via `canResolveRevisionLocally`
        // — shared with `resolveExecutableRegistrationForRevision()`'s own
        // classification so the two decisions cannot drift): a
        // `registerSource()`-registered-but-unresolved type, or one resolved
        // under a DIFFERENT revision than the stranded run's own pin, used to
        // read as ineligible here even though this engine genuinely can run it.
        isWorkflowTypeRegistered: (workflowType: string, revision: string | undefined) =>
          canResolveRevisionLocally(internals, workflowType, revision),
        // Reclaiming a stranded claim only moves ownership keys; without
        // driving the workflow it sits idle while this engine's renewal keeps
        // the claim alive, shielding it from any engine that would resume it.
        onWorkflowClaimReclaimed: async (workflowId: string) => {
          // An inline start of the workflow whose launch is queued or in flight under this claim
          // is this engine's own drive in the making, listed by a reclaim scan that took its
          // exclude set before the start folded its claim. Its flush drives the run under this
          // claim, so leave the run to it (COR-1618); waiting for the flush would wait on the host
          // under `'manual'` launch scheduling. A start enqueued under an earlier claim is stale,
          // and its flush discards it, so the replay below is the drive.
          if (defersToQueuedInlineWorkflowStart(internals, workflowId)) return;
          // A drive that began under the claim just taken is this reclaim's to leave alone: the
          // eviction and replay below restart a run driven under an EARLIER claim (this engine
          // lost it, then took it back), and a launch under this very claim began after that.
          // `recoverAll()` landing between the takeover and this call, or between a reclaim
          // listing and its attempt, is one. Evicting or replaying it would drive the generation
          // a second time (COR-1618). Whether a drive is live is read from the strategy and the
          // attempt it created, never asserted by a launch path (`isLaunchedUnderClaim`).
          // This epoch governs eviction only. The replay below reads the epoch again, after the
          // awaits, because a claim lost and taken back during them is the one it must check against.
          const claimEpoch = internals.workflowClaimRegistry?.currentEpoch(workflowId) ?? null;
          if (claimEpoch !== null && isLaunchedUnderClaim(internals, workflowId, claimEpoch)) {
            return;
          }
          // Same-engine reclaim (this engine held the claim, was deposed, and
          // later reclaimed it): deposition drops only the registry's claim
          // entry, so this engine's OLD in-memory context/generator/abort
          // controller for `workflowId` survive untouched. Evict them
          // SYNCHRONOUSLY, before any await below, so `query()` and
          // `tryInlineUpdateHandler()`'s engine-id-only staleness check
          // cannot see the same engine as both old and new holder and serve
          // reads/handler invocations from the pre-reclaim closure during this
          // async-activity-reload-and-replay window. Also drop this
          // workflow's delivered-pending-update-id claims: a claim recorded
          // by the deposed generation before losing its claim (added
          // synchronously, but its fenced response commit can still be
          // in-flight or have failed) would otherwise make every post-replay
          // drain treat that update as already delivered, and its caller
          // would never receive a response.
          internals.inlineStrategy?.evictContextForReclaim(workflowId);
          internals.deliveredPendingUpdateIds.delete(workflowId);
          // `forceReplayFromStorage` is mandatory here. Deposition drops only
          // the registry's claim entry; contexts, generators, parked markers
          // and local checkpoints all survive. Without it, `resume()`'s
          // local-ownership fast path would hand back the pre-deposition
          // handle, and this reclaim would renew a workflow that never
          // actually restarted from durable state.
          // Reload this workflow's async-activity records BEFORE replay. A
          // resolution acknowledged by the expired owner was discarded by that
          // engine's wake-ownership check, leaving only the durable record;
          // this engine's startup scan already ran, so without this bounded
          // per-workflow reload the replayed run would re-park on the same
          // deterministic token and wait forever for a delivery the completion
          // caller was already told had succeeded.
          await recoverPendingAsyncActivities(internals, workflowId);
          const gate = internals.reclaimReplayGateForTesting;
          if (gate !== undefined) await gate(workflowId);
          // Disposal can land while the reload above was in flight — recheck
          // rather than replay against a torn-down host. `markDisposing()` on
          // the reclaim target (see `ownership-bootstrap.ts`) closes the
          // takeover-CAS side of this race; this closes the drive side for a
          // takeover that had already landed before disposal was signaled.
          if (internals.disposed) return;
          // The awaits above may have spanned a claim this engine lost and took back, so the
          // replay is checked against the claim held now, not the one held on entry.
          const replayEpoch = internals.workflowClaimRegistry?.currentEpoch(workflowId) ?? null;
          await resumeFromLifecycle(
            internals,
            workflowId,
            this.#createLifecycleCallbacks(),
            internals.onRecoveredWorkflowHook,
            {
              forceReplayFromStorage: true,
              // A drive may have begun under that claim during the same awaits; the replay
              // re-checks as it registers.
              ...(replayEpoch !== null && { skipIfLaunchedUnderClaimEpoch: replayEpoch }),
            },
          );
        },
        // Owner-side signal polling (ADR 0002): without this, a signal
        // delivered to a non-owning engine is durably buffered but nobody
        // wakes this engine's parked workflow — see
        // `#buildOwnerSideSignalPollTarget`'s doc comment.
        signalPollTarget: this.#buildOwnerSideSignalPollTarget(),
        // Owner-side coordinated-update polling (WFT-79): without this, a
        // coordinated update delivered to a non-owning engine (or one that
        // arrives with no live handler/waiter yet) is durably buffered but
        // nothing drives the true owner to look again — see
        // `#buildOwnerSideUpdatePollTarget`'s doc comment.
        updatePollTarget: this.#buildOwnerSideUpdatePollTarget(),
      });
      if (internals.disposed) {
        // Disposal raced the gates. Nothing durable-and-per-engine was taken
        // (the marker stamp is store-wide and permanent either way), so there
        // is nothing to release — just discard the freshly built registry/task
        // and throw, matching `#acquireLeaseIfConfigured`'s "await resolves
        // only when genuinely bootstrapped" contract.
        throw new EngineDisposedError();
      }
      internals.workflowClaimRegistry = result.registry;
      internals.workflowClaimRenewalTask = result.renewalTask;
      internals.workflowClaimMetrics = result.metrics;
      // Independent of the durable-timer scheduler and of `startScheduler`:
      // renewal must keep running even when `startScheduler: false` stops
      // timers. Only 'automatic' mode starts the interval — 'manual' mode
      // renews solely via `runMaintenance()`'s explicit `runOnce()` call.
      if (internals.options.backgroundTaskMode === 'automatic') {
        result.renewalTask.start();
      }
    })();
    internals.inFlightOwnershipBootstrap = bootstrap;
    try {
      await bootstrap;
    } finally {
      if (internals.inFlightOwnershipBootstrap === bootstrap) {
        internals.inFlightOwnershipBootstrap = null;
      }
    }
  }

  /**
   * Stop this engine's per-workflow claim-renewal task (idempotent, synchronous
   * — `WorkflowClaimRenewalTask.stop()` only clears an interval) and detach the
   * claim registry, renewal task, and metrics recorder from `internals`,
   * mirroring `disposeLeaseManager`'s "stop, don't release" split for the
   * global lease. Releasing the claims the registry held is a separate,
   * best-effort step (`WorkflowClaimRegistry.releaseAll()`, which never
   * rejects) that each `disposeEngine` call site drives on its own schedule —
   * fire-and-forget for synchronous teardown, awaited for the async path — so
   * this helper hands the captured registry back rather than releasing it
   * itself. A no-op under `ownership: 'none'`/`'lease'`, where every field it
   * touches is always `null`.
   */
  #detachWorkflowClaimOwnership(): { registry: WorkflowClaimRegistry | null } {
    const internals = getInternals(this);
    const registry = internals.workflowClaimRegistry;
    internals.workflowClaimRenewalTask?.stop();
    internals.workflowClaimRenewalTask = null;
    internals.workflowClaimRegistry = null;
    internals.workflowClaimMetrics = null;
    return { registry };
  }

  /**
   * Best-effort release of every claim `registry` (the value
   * {@link Engine#detachWorkflowClaimOwnership} returned) held, for a
   * disposal call site to fire-and-forget or await as it sees fit.
   * `WorkflowClaimRegistry.releaseAll()` already swallows every per-workflow
   * failure internally and never rejects; the `.catch` here is defense in
   * depth against that contract ever changing, not a load-bearing guard. A
   * no-op when `registry` is `null` (every mode except `'workflow-lease'`, or
   * `'workflow-lease'` before the ownership bootstrap ever assigned one).
   * Extracted to its own method (rather than an inline `registry?.releaseAll()`
   * at each call site) purely to keep every dispose call site's own cyclomatic
   * complexity under the repository's ceiling.
   */
  async #releaseWorkflowClaimsBestEffort(registry: WorkflowClaimRegistry | null): Promise<void> {
    await registry?.releaseAll().catch(() => {});
  }

  /**
   * Tear down this engine after it has been deposed (a fenced durable write lost
   * its CAS to a newer lease epoch, or the lease manager reported a confirmed
   * `'deposed'` loss). Wired onto `internals.tearDownAfterDeposition` at
   * construction and invoked deferred (a tick after detection) by
   * {@link handleDeposition}, never inline — inline teardown would clear maps a
   * mid-advance generator still reads. Captures the lease manager before
   * `disposeEngine` detaches it, then best-effort releases the holder; the release
   * CAS-fails (the successor owns the holder now) and is a no-op that cannot
   * clobber the new owner. Skipped if the engine is already disposed, so a
   * deposition that races a normal dispose does not double-tear-down. The release
   * rejection is swallowed — best-effort teardown must not leak an unhandled
   * rejection while the engine is already unwinding.
   */
  #disposeAfterDeposition(): void {
    const internals = getInternals(this);
    if (internals.disposed) return;
    const leaseManager = internals.leaseManager;
    // Global `ownership: 'lease'`-only path (see this method's doc) — always a
    // no-op under `'workflow-lease'`/`'none'`, where both fields stay `null`.
    // Included defensively so this teardown stays correct if that ever changes.
    const { registry: workflowClaimRegistry } = this.#detachWorkflowClaimOwnership();
    disposeEngine(internals);
    if (this.#synchronousDisposeResult === null) {
      this.#synchronousDisposeResult = (leaseManager?.release() ?? Promise.resolve(true)).catch(
        () => false,
      );
    }
    void this.#synchronousDisposeResult;
    void this.#releaseWorkflowClaimsBestEffort(workflowClaimRegistry);
  }

  #startSecondInstanceDetection(): void {
    const internals = getInternals(this);
    if (!internals.options.secondInstanceDetectionEnabled) return;
    const detector = createSecondInstanceDetector({
      storage: internals.storage,
      instanceId: crypto.randomUUID(),
      getNow: internals.options.getNow,
      intervalMs: internals.options.secondInstanceHeartbeatIntervalMs,
    });
    internals.secondInstanceDetector = detector;
    const tracker = internals.cleanupIntervalDisposalTracker;
    // The tracker is constructed unconditionally just before this method runs, so
    // it is always present here; guard defensively rather than assert.
    if (tracker === null) return;
    const weakEngine = new WeakRef(this);
    const detectionInterval = setInterval(
      createSecondInstanceDetectionTick(createSecondInstanceDetectorResolver(weakEngine), tracker),
      internals.options.secondInstanceHeartbeatIntervalMs,
    );
    internals.secondInstanceDetectionInterval = detectionInterval;
    // Track the interval on the cleanup disposal tracker so BOTH cleanup paths
    // clear it: the tick self-clears via this handle on the first post-GC fire
    // (prompt), and the shared engine finalizer clears it on collection (backstop,
    // since FinalizationRegistry callbacks are not guaranteed to run promptly).
    tracker.secondInstanceDetectionInterval = detectionInterval;
  }

  #hasConfiguredRetention(): boolean {
    return hasConfiguredRetention(getInternals(this));
  }
  #setNextRetentionSweepAt(): void {
    setNextRetentionSweepAt(getInternals(this));
  }
  #ensureRetentionSweepInterval(): void {
    ensureRetentionSweepInterval(getInternals(this), {
      hasConfiguredRetention: () => this.#hasConfiguredRetention(),
      runRetentionSweep: () => this.#runRetentionSweep(),
      setNextRetentionSweepAt: () => this.#setNextRetentionSweepAt(),
    });
  }
  async #runRetentionSweep(): Promise<void> {
    return runRetentionSweep(
      getInternals(this),
      (source, error) => this.#createTerminationCallbacks().handleCleanupError(source, error),
      (workflowId) =>
        cleanupWaitersFromTermination(
          getInternals(this),
          workflowId,
          this.#createTerminationCallbacks(),
        ),
    );
  }
  #createLifecycleCallbacks(): LifecycleCallbacks {
    return createLifecycleCallbacksForEngine(this);
  }
  #createTerminationCallbacks(): TerminationCallbacks {
    return createTerminationCallbacksForEngine(this);
  }
  #createRegistrationCallbacks(): RegistrationCallbacks {
    return createRegistrationCallbacksForEngine(this);
  }
  #createBroadcastCallbacks(): BroadcastCallbacks {
    return createBroadcastCallbacksForEngine(this);
  }
  #createInlineParkingCallbacks(): InlineParkingCallbacks {
    return createInlineParkingCallbacksForEngine(this);
  }
  /**
   * Build the real owner-side signal-poll target (ADR 0002 § "Signal
   * delivery needs more than a classification") for `ownership:
   * 'workflow-lease'`. `ownership-bootstrap.ts`'s
   * `buildOwnerSideSignalPollTarget` stays independent of `EngineInternals`;
   * this is the one place that supplies its `OwnerSideSignalPollSources` as
   * closures over `getInternals(this)`, covering both in-memory populations
   * a parked `waitForSignal()` can land in — checkpoint-parked workflows
   * (`internals.parkedInlineWorkflows`/`pendingTimelineEntries`) and live
   * signal waiters (`internals.signalWaiters`/`signalWaitersByWorkflow`, the
   * `ctx.race`/`ctx.all` and query/update-handler population). Without this
   * wiring `bootstrapWorkflowLeaseOwnership` never receives a
   * `signalPollTarget`, and a signal delivered to a non-owning engine hangs
   * the parked workflow until an unrelated wake happens to occur.
   */
  #buildOwnerSideSignalPollTarget(): OwnerSideSignalPollTarget {
    const internals = getInternals(this);
    const sources: OwnerSideSignalPollSources = {
      listParkedInlineWorkflowIds: () => internals.parkedInlineWorkflows,
      isParkedInlineWorkflow: (workflowId) => internals.parkedInlineWorkflows.has(workflowId),
      parkedSignalName: (workflowId) => {
        const pending = internals.pendingTimelineEntries.get(workflowId);
        return pending?.entry.operationType === 'wait-signal'
          ? pending.entry.operationLabel
          : undefined;
      },
      listSignalWaiterEntries: function* signalWaiterEntries() {
        for (const [workflowId, waiterKeys] of internals.signalWaitersByWorkflow) {
          if (typeof waiterKeys === 'string') {
            yield [workflowId, waiterKeys] as const;
            continue;
          }
          for (const waiterKey of waiterKeys) {
            yield [workflowId, waiterKey] as const;
          }
        }
      },
      hasBufferedSignal: (workflowId, signalName) =>
        hasBufferedSignalFromInternals(internals, workflowId, signalName),
      resumeParkedInlineWorkflow: (workflowId) =>
        resumeParkedInlineWorkflowFromInternals(
          internals,
          workflowId,
          this.#createInlineParkingCallbacks(),
        ),
      dispatchSignalDelivered: (workflowId, signalName) => {
        this.dispatchEvent(new SignalDeliveredEvent(workflowId, signalName));
      },
      // Waking a signal waiter advances the workflow's generator, so it is a
      // claim-requiring wake path. `runOnce()` continues into signal polling
      // even after a failed renewal has dropped this engine's claim entry, so
      // without this a buffered signal would wake a deposed generator while the
      // successor advances its replayed one. `ownership-bootstrap.ts` cannot
      // call `confirmWakeOwnership` itself — it deliberately does not depend on
      // `EngineInternals` — so the engine supplies it here.
      confirmSignalWakeOwnership: (workflowId) =>
        confirmWakeOwnership(internals, workflowId, 'signal'),
      wakeSignalWaiter: (workflowId, waiterKey) => {
        const waiter = internals.signalWaiters.get(waiterKey);
        if (waiter === undefined) return;
        // Only invoke the waiter this call actually removed — see
        // `releaseSignalWaiter`. The poll's ownership confirmation above is an
        // await, so the waiter can be replaced meanwhile.
        if (releaseSignalWaiter(internals, workflowId, waiterKey, waiter)) {
          waiter();
        }
      },
    };
    return buildOwnerSideSignalPollTarget(sources);
  }
  #createUpdateCallbacks(): UpdateCallbacks {
    return createUpdateCallbacksForEngine(this);
  }
  /**
   * Build the real owner-side update-poll target (WFT-79) for `ownership:
   * 'workflow-lease'`. `deliverCoordinatedUpdateToWaiterIfAvailable` and
   * `processPendingUpdatesForHandlers` already discard/refuse to act when
   * this engine no longer owns the workflow (`confirmWakeOwnership`/
   * `isLiveContextStale`), and are otherwise idempotent — safe to call
   * against a workflow with no pending updates or no matching handler/waiter
   * at all — so this poll drains unconditionally rather than needing its own
   * ownership pre-check. Without this wiring, a coordinated update or a
   * parked `ctx.waitForUpdate()` on the true owner is never re-checked once
   * the original `setTimeout(0)` drain (fired only on the engine that
   * RECEIVED the update call) has run its course, leaving the request
   * durable but undelivered until something unrelated drives that workflow.
   */
  #buildOwnerSideUpdatePollTarget(): OwnerSideUpdatePollTarget {
    const internals = getInternals(this);
    return {
      listHeldWorkflowIds: () => internals.workflowClaimRegistry?.listHeldWorkflowIds() ?? [],
      hasPendingUpdates: async (workflowId) => {
        const pending = await internals.updateCoordinator.getPendingUpdates(workflowId);
        return pending.length > 0;
      },
      drainPendingUpdates: async (workflowId) => {
        await processPendingUpdatesForHandlersFromInternals(
          internals,
          workflowId,
          createPendingUpdateCallbacksForEngine(this),
        );
        // `processPendingUpdatesForHandlers` only drains updates matching a
        // currently-registered `ctx.onUpdate()` handler. Remaining pending
        // updates may instead have a parked `ctx.waitForUpdate()` waiter —
        // `deliverCoordinatedUpdateToWaiterIfAvailable` is itself a no-op
        // when no waiter is registered for a given update's name, so calling
        // it for every still-pending record is safe.
        const stillPending = await internals.updateCoordinator.getPendingUpdates(workflowId);
        const updateCallbacks = this.#createUpdateCallbacks();
        for (const updateRequest of stillPending) {
          await deliverCoordinatedUpdateToWaiterIfAvailableFromInternals(
            internals,
            workflowId,
            updateRequest,
            false,
            updateCallbacks,
          );
        }
      },
    };
  }
  #createTimeOperationCallbacks(): TimeOperationCallbacks {
    return createTimeOperationCallbacksForEngine(this);
  }
  #resolveWorkflowTypeTarget(target: string | Function): string {
    return resolveWorkflowTypeTargetFromRegistration(
      getInternals(this),
      target,
      this.#createRegistrationCallbacks(),
    );
  }
  get state(): EngineStateNamespace {
    const storage = getInternals(this).storage;
    return {
      execution: <T>(
        ownerWorkflowId: string,
        key: string,
        options?: AtomicStateOptions<T>,
      ): AtomicState<T> =>
        new AtomicState<T>(storage, KEYS.stateExecution(ownerWorkflowId, key), options),
      workflow: <T>(
        workflowType: string,
        key: string,
        options?: AtomicStateOptions<T>,
      ): AtomicState<T> =>
        new AtomicState<T>(storage, KEYS.stateWorkflow(workflowType, key), options),
    };
  }
  get workflows(): EngineWorkflowsNamespace {
    return createEngineWorkflowsNamespace(this as unknown as Engine);
  }

  /** Return detached snapshots of the alert rules that are currently firing. */
  getActiveAlerts(): readonly AlertStateSnapshot[] {
    return getInternals(this).alertManager?.activeStates ?? [];
  }

  async #handleStrategyMessage(message: WorkerOutboundMessage): Promise<void> {
    return handleStrategyMessageFromInternals(
      getInternals(this),
      message,
      this.#createInlineParkingCallbacks(),
    );
  }
  #broadcast(message: Record<string, unknown>): void {
    return broadcastFromInternals(getInternals(this), message, this.#createBroadcastCallbacks());
  }

  /**
   * Register a workflow by name or definition, or register an activity
   * definition. Definition overloads return this same engine with the
   * definition added to its phantom type registry. This is additive over the
   * module-augmented default registry; construct `new Engine<{}, {}>()` for a
   * strict local registry.
   *
   * @example
   * ```ts
   * import { Engine, workflow, type WorkflowContext } from '@lostgradient/weft';
   *
   * const engine = new Engine();
   * engine.register(
   *   workflow({ name: 'hello' }).execute(async function* (_ctx: WorkflowContext, name: string) {
   *     return `Hello, ${name}`;
   *   }),
   * );
   * ```
   */
  /**
   * Builder-workflow registration with a parameter-position name-conflict
   * guard. New names widen the engine's typed workflow registry; re-registering
   * a name already present intersects the parameter type with
   * {@link WorkflowAlreadyRegistered} — a branded marker no real
   * `WorkflowDefinition` satisfies — so the call line itself fails to compile.
   *
   * Runtime is more lenient: registering the same `WorkflowDefinition` object
   * reference again is idempotent (no-op); same-name-different-object throws.
   * TypeScript cannot distinguish the two at the type level. Callers needing
   * the runtime-idempotent path from TypeScript must use a documented escape
   * hatch (e.g. `engine.register(welcome as never)`).
   */
  // Workflow-definition overload — single overload combining the
  // name-conflict guard and the additive case. Splitting the guard onto a
  // separate overload would let the unguarded fallback absorb conflict calls
  // (TS overload resolution picks the next overload when an earlier one's
  // parameter is unsatisfiable). The conditional intersection on the
  // parameter keeps the call line itself failing to compile when the name is
  // already registered.
  register<TDefinition extends AnyWorkflowDefinition>(
    workflow: TDefinition &
      (TDefinition['name'] extends keyof TWorkflows
        ? WorkflowAlreadyRegistered<TDefinition['name']>
        : unknown),
  ): Engine<TWorkflows & InferWorkflowEntry<TDefinition>, TActivities>;
  register<
    TDefinition extends AnyActivityDefinition,
    TName extends Extract<keyof TActivities, string> & ActivityDefinitionName<TDefinition>,
  >(
    definition: TDefinition & {
      readonly name: TName;
      readonly execute: RegisteredActivityDefinitionExecute<TActivities, TName>;
    },
  ): Engine<TWorkflows, TActivities & InferActivityEntry<TDefinition>>;
  register<TDefinition extends AnyActivityDefinition>(
    definition: ActivityDefinitionName<TDefinition> extends Extract<keyof TActivities, string>
      ? never
      : TDefinition,
  ): Engine<TWorkflows, TActivities & InferActivityEntry<TDefinition>>;
  register(definition: unknown): unknown {
    if (isActivityDefinition(definition)) {
      this.#registerActivityDefinition(definition);
      return typedEngineView(this);
    }

    registerWorkflow(getInternals(this), definition, this.#createRegistrationCallbacks());
    return typedEngineView(this);
  }
  /**
   * Record `source` as a lazily-resolvable dynamic workflow source
   * (WFT-13/14): synchronous, and it never invokes `source.load` — it only
   * records a catalog candidate keyed `(source.descriptor.name,
   * source.descriptor.revision)`. Call `resolveWorkflowSource()` to
   * actually load, validate, and install it. A workflow name may not be
   * both eagerly registered (`engine.register()`) and a dynamic source;
   * registering the identical `source` reference twice for the same
   * `(name, revision)` is idempotent.
   *
   * @example
   * ```ts
   * import { Engine, workflowSource } from '@lostgradient/weft';
   *
   * declare const loadCheckout: () => Promise<{
   *   checkout: import('@lostgradient/weft').WorkflowDefinition<unknown, unknown, 'checkout'>;
   * }>;
   * const engine = new Engine();
   * engine.registerSource(
   *   workflowSource(
   *     { name: 'checkout', location: './checkout.ts', exportName: 'checkout', revision: 'r1' },
   *     loadCheckout,
   *   ),
   * );
   * ```
   */
  registerSource(source: WorkflowSourceHandle): void {
    registerWorkflowSource(getInternals(this), source);
  }
  /**
   * Load, validate, and install one dynamic workflow source revision
   * previously recorded via {@link Engine.registerSource}. Single-flight
   * per `(name, revision)`: concurrent callers for the same key share one
   * loader invocation. Does not wire `engine.start()` or recovery to await
   * resolution — that is a later batch's job (WFT-15).
   *
   * @example
   * ```ts
   * import { Engine } from '@lostgradient/weft';
   *
   * declare const engine: Engine;
   * const record = await engine.resolveWorkflowSource('checkout', 'r1');
   * console.log(record.manifest.revision);
   * ```
   */
  async resolveWorkflowSource(
    name: string,
    revision: string,
    options?: ResolveWorkflowSourceOptions,
  ): Promise<WorkflowRevisionRecord> {
    return resolveWorkflowSourceImpl(this as unknown as Engine, name, revision, options);
  }
  /**
   * Register every workflow from an object map at once and return a typed
   * engine view that exposes the newly added workflow names.
   *
   * Mirrors `Engine.create({ workflows })` for post-construction use. The map
   * key is canonical: if a value's runtime `name` disagrees with its key, the
   * call throws {@link EngineCreateNameMismatchError} before any partial
   * registration completes (insertion order — earlier entries persist).
   *
   * @example
   * ```ts
   * import { Engine, workflow } from '@lostgradient/weft';
   *
   * const welcome = workflow({ name: 'welcome' })
   *   .execute(async function* (_ctx, name: string) {
   *     return `Hello, ${name}`;
   *   });
   *
   * const engine = new Engine();
   * const typedEngine = engine.registerWorkflows({ welcome });
   * await typedEngine.start('welcome', 'Ada');
   * ```
   */
  registerWorkflows<TWorkflowDefinitions extends Record<string, AnyWorkflowDefinition>>(
    workflows: TWorkflowDefinitions,
  ): Engine<TWorkflows & InferWorkflowEntries<TWorkflowDefinitions>, TActivities> {
    for (const [name, definition] of Object.entries(workflows)) {
      if (name !== definition.name) {
        throw new EngineCreateNameMismatchError('workflow', name, definition.name);
      }
      // Cast through `never` to bypass the parameter-position collision guard.
      // `registerWorkflows` is the documented opt-in for batch registration
      // and validates key=name above; the runtime collision rule still
      // applies and throws same-name-different-ref. The brand only protects
      // call-site typos in user code, not the engine's own batch helper.
      (this.register as (workflow: AnyWorkflowDefinition) => unknown)(definition);
    }
    return typedEngineView(this);
  }

  addInterceptor(interceptor: Interceptor): void {
    getInternals(this).interceptors.push(interceptor);
    // Adding ANY interceptor invalidates BOTH composed caches because the
    // unified list feeds both pipelines. Use `undefined` to mean
    // "uncomputed" so the next call recomputes; `null` would be
    // indistinguishable from a legitimate computed-empty result.
    getInternals(this).composedWorkflowInterceptor = undefined;
    getInternals(this).composedActivityInterceptor = undefined;
  }
  #registerActivityDefinition(definition: AnyActivityDefinition): void {
    assertActivitySchemas(getInternals(this).options.schemaPolicy, definition);
    getInternals(this).activityRegistry.register(definition.name, definition);
  }

  protected resolveRegisteredActivity(name: string): RegisteredActivityFunction | undefined {
    return getInternals(this).activityRegistry.resolve(name);
  }

  protected registerActivityFunction(
    name: string,
    fn: Function,
    options?: ActivityRegistrationOptions,
  ): void {
    getInternals(this).activityRegistry.register(name, fn, options);
  }

  protected unregisterRegisteredActivity(name: string): void {
    getInternals(this).activityRegistry.unregister(name);
  }

  getWorkflowDefinition(type: string): RegisteredWorkflowDefinition | undefined {
    const registration = getInternals(this).registrations.get(type);
    return registration === undefined ? undefined : copyWorkflowDefinition(type, registration);
  }
  listWorkflowDefinitions(): RegisteredWorkflowDefinition[] {
    return [...getInternals(this).registrations.entries()].map(([type, registration]) =>
      copyWorkflowDefinition(type, registration),
    );
  }
  getActivityDefinition(name: string): ActivityMetadata | undefined {
    return getInternals(this).activityRegistry.getDefinition(name);
  }
  /**
   * The function registered under `name` in the engine's global activity registry, or `undefined`
   * when none is. A host that runs activities it did not register itself (a document workflow host
   * bridging to the engine's activities) calls it; it reads the registry only and runs nothing.
   */
  getActivityFunction(name: string): RegisteredActivityFunction | undefined {
    return getInternals(this).activityRegistry.resolve(name);
  }
  listActivityDefinitions(): ActivityMetadata[] {
    return getInternals(this).activityRegistry.listDefinitions();
  }
  /**
   * Resolve one activity's catalog metadata against the EAGER per-workflow
   * `.activities({...})` registry only, falling back to the global registry
   * — never a `registerSource()`-registered type's dynamic-source revision,
   * resolved or not (WFT-19: `internals.activityRegistriesByWorkflow` is
   * eager-only as of this batch; a dynamic-source workflow's own activity
   * dispatch resolves via the running instance's exact `(type, revision)`
   * pin instead, in `activity-resolution.ts`, which this synchronous,
   * type-only accessor has no instance to pin against). Build tooling
   * (`buildWorkerManifestFromRegistry`) uses this so a workflow-scoped
   * activity's schema, not a same-named global activity's, feeds its
   * `contractHash` when both are registered.
   */
  getWorkflowActivityDefinition(
    workflowType: string,
    activityName: string,
  ): ActivityMetadata | undefined {
    const internals = getInternals(this);
    const perWorkflow = internals.activityRegistriesByWorkflow
      .get(workflowType)
      ?.getDefinition(activityName);
    return perWorkflow ?? internals.activityRegistry.getDefinition(activityName);
  }
  /**
   * List every activity definition registered on this workflow's own
   * per-workflow `.activities({...})` registry — name, schema, description,
   * tags, retry/timeout metadata, never a handler function. Returns an
   * empty array for a workflow with no `.activities({...})` step (including
   * an unknown `workflowType`), never `undefined`, so a caller can fold the
   * result straight into a contract without an existence check first.
   *
   * Companion to {@link getWorkflowActivityDefinition}: that resolves one
   * activity by name with the per-workflow-first, global-fallback dispatch
   * order; this enumerates only the names the EAGER per-workflow registry
   * itself declares — activities a workflow reaches solely through the
   * global registry are deliberately excluded, and so (as of WFT-19) is
   * every `registerSource()`-registered type regardless of whether a
   * revision has been resolved (see {@link getWorkflowActivityDefinition}'s
   * doc). Build tooling that needs a workflow's full scoped-activity
   * contract set (`buildRegistrySnapshot`,
   * `worker/manifest/registry-contract-builder.ts`) uses this instead of
   * reaching into engine internals directly.
   */
  listWorkflowActivityDefinitions(workflowType: string): ActivityMetadata[] {
    const internals = getInternals(this);
    return internals.activityRegistriesByWorkflow.get(workflowType)?.listDefinitions() ?? [];
  }
  async start<TName extends KnownWorkflowNames<TWorkflows>>(
    type: TName,
    input: WorkflowInput<TWorkflows, TName>,
    options?: StartWorkflowOptions<WorkflowServices<TWorkflows, TName>>,
  ): Promise<WorkflowHandle<WorkflowOutput<TWorkflows, TName>>>;
  async start<TName extends string>(
    type: UnknownWorkflowNameWhenDefaultRegistryIsEmpty<TWorkflows, TName>,
    input: unknown,
    options?: StartWorkflowOptions,
  ): Promise<WorkflowHandle>;
  async start(
    type: string,
    input: unknown,
    options?: StartWorkflowOptions,
  ): Promise<WorkflowHandle> {
    // Lease-ownership precondition: a new-workflow start must hold the lease (and
    // have recovered) first. This rejects on the awaited entry — unlike the
    // fenced-write throw, which the inline strategy swallows. No-op when
    // ownership is 'none'.
    assertLeaseHeldForEngineWork(getInternals(this));
    // `this` is `Engine<TWorkflows, TActivities>`, a proper generic
    // instantiation TypeScript refuses to narrow directly to the bare
    // `Engine` type `ensureWorkflowCatalogReady` is typed against — the same
    // generic-registry variance every `server/**` `engine as Engine` call
    // site already works around, but `this` specifically needs the
    // `unknown` bridge TS's own diagnostic suggests. Repeated at every other
    // `ensureWorkflowCatalogReady(this as unknown as Engine)` call site below.
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    if (options?.idempotencyKey !== undefined) {
      return startWithIdempotencyFromLifecycle(
        getInternals(this),
        type,
        input,
        options,
        this.#createLifecycleCallbacks(),
      );
    }
    return startWorkflowFromLifecycle(
      getInternals(this),
      type,
      input,
      options,
      undefined,
      this.#createLifecycleCallbacks(),
    );
  }
  /**
   * Two-phase alternative to {@link Engine.start} (COR-75): commit the
   * initial durable workflow record — readable via `engine.get(handle.id)` /
   * `engine.list()` — without beginning execution. Call `handle.launch()`
   * afterward to begin execution (same ownership and lease semantics as
   * `start()`, since the claim is already acquired here), or
   * `handle.abandon()` to discard the prepared run without ever launching
   * it, which records a terminal `'cancelled'` transition instead of leaving
   * an orphaned `'pending'` record.
   *
   * Use this when your own contract requires the durable record to exist
   * before your own start hook returns, and paying that hook's latency
   * inside the durable commit (or reordering with a compensating cancel)
   * isn't acceptable.
   *
   * `options.idempotencyKey` and `options.startAt`/`options.startAfter` are
   * not supported here — the former has no prepared-but-uncommitted
   * equivalent to converge on, and the latter is a second, conflicting
   * "when does this launch" mechanism. Use `start()` for either.
   */
  /** Hold the workflow lease before a host advances its reserved-start generation. */
  async reserveStartClaim(
    workflowId: string,
  ): Promise<{ handoff(): void; release(): Promise<void> }> {
    const internals = getInternals(this);
    if (internals.options.ownershipMode !== 'workflow-lease')
      throw new Error('Reserved starts require workflow-lease ownership.');
    if (this.#reservedStartClaims.has(workflowId))
      throw new WorkflowClaimUnavailableError(workflowId, null);
    this.#reservedStartClaims.add(workflowId);
    try {
      const acquired = await acquireReservedWorkflowClaim(internals, workflowId);
      if (!acquired.freshlyAcquired) throw new WorkflowClaimUnavailableError(workflowId, null);
      let settled = false;
      return {
        handoff: () => {
          if (!settled) {
            settled = true;
            this.#reservedStartClaims.delete(workflowId);
          }
        },
        release: async () => {
          if (settled) return;
          settled = true;
          try {
            await releaseFreshlyAcquiredResumeClaim(internals, workflowId, acquired.epoch);
          } finally {
            this.#reservedStartClaims.delete(workflowId);
          }
        },
      };
    } catch (error) {
      this.#reservedStartClaims.delete(workflowId);
      throw error;
    }
  }

  /** Reacquire a matching pending record for an explicitly reserved start. */
  async adoptPrepared(
    type: string,
    input: unknown,
    options: StartWorkflowOptions & { id: string },
  ): Promise<PreparedWorkflowHandle> {
    assertLeaseHeldForEngineWork(getInternals(this));
    if (!isWorkflowCatalogReady(this as unknown as Engine))
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    const { handle, context } = await adoptPreparedWorkflowFromLifecycle(
      getInternals(this),
      type,
      input,
      options,
      this.#createLifecycleCallbacks(),
    );
    return {
      id: handle.id,
      release: () => releasePreparedWorkflowFromLifecycle(getInternals(this), context),
      launch: () =>
        launchPreparedWorkflowFromLifecycle(
          getInternals(this),
          context,
          this.#createLifecycleCallbacks(),
        ),
      abandon: () =>
        abandonPreparedWorkflowFromLifecycle(getInternals(this), context, async (workflowId) => {
          if (
            getInternals(this).options.ownershipMode === 'workflow-lease' &&
            context.claimEpoch === undefined
          )
            throw new Error(`Prepared workflow "${workflowId}" has no claim epoch.`);
          await terminateWorkflowFromTermination(
            getInternals(this),
            workflowId,
            'cancelled',
            this.#createTerminationCallbacks(),
            PREPARED_WORKFLOW_ABANDONED_REASON,
            0,
            undefined,
            context.claimEpoch,
          );
        }),
    };
  }

  /** Prepare a registered workflow with its typed input before starting it. */
  async prepare<TName extends KnownWorkflowNames<TWorkflows>>(
    type: TName,
    input: WorkflowInput<TWorkflows, TName>,
    options?: Omit<
      StartWorkflowOptions<WorkflowServices<TWorkflows, TName>>,
      'idempotencyKey' | 'startAt' | 'startAfter'
    >,
  ): Promise<PreparedWorkflowHandle<WorkflowOutput<TWorkflows, TName>>>;
  async prepare<TName extends string>(
    type: UnknownWorkflowNameWhenDefaultRegistryIsEmpty<TWorkflows, TName>,
    input: unknown,
    options?: Omit<StartWorkflowOptions, 'idempotencyKey' | 'startAt' | 'startAfter'>,
  ): Promise<PreparedWorkflowHandle>;
  async prepare(
    type: string,
    input: unknown,
    options?: StartWorkflowOptions,
  ): Promise<PreparedWorkflowHandle> {
    if (options?.idempotencyKey !== undefined) {
      throw new StartWorkflowValidationError(
        'options.idempotencyKey is not supported by engine.prepare(); use engine.start() instead.',
      );
    }
    assertLeaseHeldForEngineWork(getInternals(this));
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    const { handle, context } = await prepareWorkflowFromLifecycle(
      getInternals(this),
      type,
      input,
      options,
      this.#createLifecycleCallbacks(),
    );
    return {
      id: handle.id,
      release: () => releasePreparedWorkflowFromLifecycle(getInternals(this), context),
      launch: () =>
        launchPreparedWorkflowFromLifecycle(
          getInternals(this),
          context,
          this.#createLifecycleCallbacks(),
        ),
      abandon: () =>
        abandonPreparedWorkflowFromLifecycle(getInternals(this), context, async (workflowId) => {
          if (
            getInternals(this).options.ownershipMode === 'workflow-lease' &&
            context.claimEpoch === undefined
          )
            throw new Error(`Prepared workflow "${workflowId}" has no claim epoch.`);
          await terminateWorkflowFromTermination(
            getInternals(this),
            workflowId,
            'cancelled',
            this.#createTerminationCallbacks(),
            PREPARED_WORKFLOW_ABANDONED_REASON,
            0,
            undefined,
            context.claimEpoch,
          );
        }),
    };
  }
  /**
   * Atomically start a workflow or signal it if it already exists
   * (signal-with-start). With an absent target, the workflow record and the
   * first signal commit in one batch and the freshly-launched run consumes the
   * signal on its first drive. A non-terminal target (running, pending, or
   * suspended) is signalled through a workflow-serialized signal path. If
   * terminal completion wins that handoff, the target is treated as terminal:
   * the default path throws {@link StartOrSignalConflictError}, while
   * `options.onTerminalConflict: 'start-new'` transfers the signal to the
   * replacement run. A terminal target throws {@link StartOrSignalConflictError}
   * unless `options.onTerminalConflict: 'start-new'` is supplied with an explicit
   * workflow id and deterministic `signal.signalId`.
   *
   * Concurrent callers converge on one workflow and one delivered signal. Pass
   * `options.idempotencyKey` to dedup independent callers (e.g. retried
   * webhooks); the signal id derives from the key when `signal.signalId` is
   * omitted, so callers that share only the key still converge. `signal.signalId`
   * and `options.idempotencyKey` are mutually exclusive (provide exactly one), as
   * are `options.id` and `options.idempotencyKey`. Requires a storage backend
   * with `conditionalBatch`.
   */
  async startOrSignal<TName extends KnownWorkflowNames<TWorkflows>>(
    type: TName,
    input: WorkflowInput<TWorkflows, TName>,
    signal: StartOrSignalSignal,
    options?: StartOrSignalOptions<WorkflowServices<TWorkflows, TName>>,
  ): Promise<StartOrSignalResult<WorkflowOutput<TWorkflows, TName>>>;
  async startOrSignal<TName extends string>(
    type: UnknownWorkflowNameWhenDefaultRegistryIsEmpty<TWorkflows, TName>,
    input: unknown,
    signal: StartOrSignalSignal,
    options?: StartOrSignalOptions,
  ): Promise<StartOrSignalResult>;
  async startOrSignal(
    type: string,
    input: unknown,
    signal: StartOrSignalSignal,
    options?: StartOrSignalOptions,
  ): Promise<StartOrSignalResult> {
    // Lease-ownership precondition (same as `start`): startOrSignal may durably
    // create a fresh run, so it must hold the lease first. No-op for 'none'.
    assertLeaseHeldForEngineWork(getInternals(this));
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    return startOrSignalFromLifecycle(
      getInternals(this),
      type,
      input,
      signal,
      options,
      this.#createStartOrSignalCallbacks(),
    );
  }
  #createStartOrSignalCallbacks(): StartOrSignalCallbacks {
    return {
      ...this.#createLifecycleCallbacks(),
      signalExistingWorkflow: (workflowId, signalName, payload, signalId) =>
        runSerializedWorkflowStateWrite(getInternals(this), workflowId, async () => {
          const state = await loadWorkflowState(getInternals(this), workflowId);
          if (state && isTerminalWorkflowStatus(state.status)) {
            throw new StartOrSignalConflictError(workflowId, state.status);
          }
          await this.signal(workflowId, signalName, payload, { signalId });
        }),
    };
  }
  getHandle(workflowId: string): WorkflowHandle {
    const entry = getInternals(this).handleCache.get(workflowId);
    if (entry) {
      const existing = entry.ref.deref();
      if (existing) return existing;
    }
    return createWorkflowHandleWithResultPromiseFromInternals(getInternals(this), workflowId);
  }
  async list<
    const TAttributeKeys extends readonly AttributeFilterKey[] = readonly AttributeFilterKey[],
  >(
    filter?: TypedListFilter<TAttributeKeys>,
    options?: ListOptions,
  ): Promise<PaginatedResult<WorkflowSummary>> {
    return listWorkflows(getInternals(this), filter, options);
  }
  async aggregate(
    filter: ListFilter | undefined,
    options: AggregateOptions,
  ): Promise<AggregateResult> {
    return aggregateWorkflows(getInternals(this), filter, options);
  }
  getRetentionOverview(): RetentionOverview {
    return getRetentionOverviewSnapshot(getInternals(this), (type) =>
      resolveWorkflowTypeRetention(getInternals(this), type),
    );
  }
  /**
   * Run one host-driven maintenance cycle. This runs the `ownership:
   * 'workflow-lease'` construction gates (idempotent — a no-op once already
   * bootstrapped) and one per-workflow claim-renewal pass, fires due durable
   * timers, deletes expired update responses, applies configured retention,
   * and re-evaluates alert rules without relying on process-local intervals.
   *
   * Use with `backgroundTasks: 'manual'` from a serverless alarm, Cron trigger,
   * or another externally scheduled wake-up. Concurrent calls are safe, but a
   * host should await each cycle before scheduling another. Under `ownership:
   * 'workflow-lease'`, this is also the ONLY thing that renews this engine's
   * per-workflow claims in manual mode — no interval is ever started for
   * `backgroundTasks: 'manual'`. Schedule the next wake-up from `nextDueAt()`, which includes
   * renewal deadlines while this engine holds claims. Renewal uses `getNow()`, including when
   * this cycle fires early; the optional `now` argument controls the durable-timer tick only.
   */
  async runMaintenance(now = getInternals(this).options.getNow()): Promise<void> {
    const internals = getInternals(this);
    await this.#bootstrapOwnershipIfConfigured();
    // Renew claims before firing timers so a workflow woken by this same tick's
    // scheduler.tick() resumes under a freshly confirmed claim rather than one
    // that is about to lapse.
    await internals.workflowClaimRenewalTask?.runOnce();
    // No timer runs in this mode, so the cross-engine result poll that
    // `getWorkflowResultPromise` would otherwise schedule is driven here.
    // Without it a manual-mode engine awaiting a child claimed by another
    // engine would never observe that child terminate.
    await pollPendingCrossEngineResultWaiters(internals);
    // The same, for a parent awaiting a child this engine lost to a checkpoint race.
    await pollChildOutcomes(internals);
    await internals.scheduler.tick(now);
    try {
      await internals.updateCoordinator.cleanupExpiredResponses();
    } catch (error) {
      this.#createTerminationCallbacks().handleCleanupError('cleanupExpiredResponses', error);
    }
    if (this.#hasConfiguredRetention()) {
      await this.#runRetentionSweep();
    }
    internals.alertManager?.tick();
    await internals.workflowRefreshCoordinator?.runMaintenance();
  }
  /**
   * The earliest epoch-millisecond time at which {@link Engine.runMaintenance} has durable work to
   * do, or `undefined` when it has none: the host arms its next alarm for this time, and deletes
   * the alarm on `undefined`. Call it after every `runMaintenance()` and after any request that
   * starts, signals, cancels or reschedules work. A time at or before now means work is due now.
   *
   * It reads the earliest of: a durable timer (a sleep or retry backoff, an execution deadline, a
   * condition deadline, a delayed start, a schedule's next tick, a terminal cleanup, a finalizer
   * retry), the retention deadline of the oldest terminal run a policy covers, a held workflow
   * claim's renewal deadline in manual mode, and now while this
   * engine is still driving a run toward its next durable wait (a start whose first turn has not
   * written, or an activity executing). Housekeeping that rides every cycle without a due time of
   * its own, such as update-response expiry, alert evaluation and source refresh, is not a source.
   * It starts no timer under `backgroundTasks: 'manual'`, writes nothing, and reads one key per
   * timer source plus, with retention configured, the terminal runs it must examine to find the
   * earliest deadline (see `nextRetentionDeadline`).
   */
  async nextDueAt(): Promise<number | undefined> {
    return nextDueAtFromInternals(getInternals(this));
  }
  /**
   * Deterministically drain the inline launch queue (COR-74): every queued
   * inline workflow start's first turn — and any further turn a `defer: true`
   * (the default) `start()` left running to completion, plus any child start
   * it enqueues synchronously via `ctx.startChild()` — is driven right now,
   * through the exact same code path a scheduled flush uses. No step
   * execution is skipped or stubbed.
   *
   * Under the default `inlineLaunchScheduling: 'event-loop'`, an inline
   * workflow's first turn is otherwise deferred behind a `MessageChannel`
   * `postMessage` (or `setTimeout(0)` when `MessageChannel` is unavailable) —
   * a real event-loop macrotask with no fake-timer injection point. Construct
   * the engine with `inlineLaunchScheduling: 'manual'` to skip that scheduling
   * entirely and call this instead, so a deterministic test can drive a
   * multi-step inline workflow to completion under fake timers with no real
   * macrotask.
   *
   * Safe to call under `'event-loop'` mode too — it simply runs the queue now
   * instead of waiting for the already-scheduled flush, which becomes a no-op
   * once it eventually fires against an empty queue. A no-op when nothing is
   * queued.
   */
  async flushInlineLaunches(): Promise<void> {
    await flushQueuedInlineWorkflowStartsForEngine(this);
  }
  /**
   * The `runConcurrency` cap, the ids of the counted runs this engine is executing, and the ids of
   * the counted starts whose first turn waits for one of them to end, oldest first. `null` when the
   * engine was built without `runConcurrency`.
   */
  runConcurrency(): RunConcurrencySnapshot | null {
    return runConcurrencySnapshot(getInternals(this));
  }
  /**
   * Permanently delete the terminal workflows that match `filter` (every terminal workflow when
   * it is omitted) and report how many were removed. Called with no `options` it deletes at once.
   *
   * With `options` it follows the confirmation-token protocol of the other bulk operations:
   * `{ dryRun: true }` returns the bulk dry-run result (`matched`, `scope`, a sample of ids, a
   * `confirmationToken`) and writes nothing, and `{ confirmationToken }` deletes exactly the runs
   * that preview named, throwing `BulkOperationConfirmationError` when the filter no longer
   * produces the token.
   */
  async purge(
    filter: ListFilter | undefined,
    options: BulkOperationDryRunOptions,
  ): Promise<BulkOperationDryRunResult>;
  /** Commit a confirmed preview, or purge matching terminal workflows immediately when no options are supplied. */
  async purge(filter?: ListFilter, options?: BulkOperationCommitOptions): Promise<PurgeResult>;
  async purge(
    filter?: ListFilter,
    options?: BulkOperationDryRunOptions | BulkOperationCommitOptions,
  ): Promise<PurgeResult | BulkOperationDryRunResult> {
    return purgeWorkflows(
      getInternals(this),
      filter,
      (workflowId) =>
        cleanupWaitersFromTermination(
          getInternals(this),
          workflowId,
          this.#createTerminationCallbacks(),
        ),
      options,
    );
  }
  /**
   * Purge one terminal workflow by its exact id: everything `purge()` deletes for a run, for a
   * caller that means one run and no other. `purge({ idPrefix })` also matches every workflow
   * whose id begins with the prefix, and refuses an id outside its `[A-Za-z0-9_-]` alphabet; this
   * reads the id as given and reaches nothing else. Resolves `true` when the workflow was deleted,
   * and `false` when nothing is stored under the id, the workflow is not terminal, it still owes
   * its finalizer, or it moved before the delete committed. Safe to repeat.
   */
  async purgeById(workflowId: string): Promise<boolean> {
    return purgeWorkflowById(getInternals(this), workflowId, (id) =>
      cleanupWaitersFromTermination(getInternals(this), id, this.#createTerminationCallbacks()),
    );
  }
  async cancelAll(
    filter: ListFilter,
    options: BulkOperationDryRunOptions,
  ): Promise<BulkOperationDryRunResult>;
  async cancelAll(
    filter: ListFilter,
    options?: BulkOperationCommitOptions,
  ): Promise<BulkCancelResult>;
  async cancelAll(
    filter: ListFilter,
    options?: BulkOperationDryRunOptions | BulkOperationCommitOptions,
  ): Promise<BulkCancelResult | BulkOperationDryRunResult> {
    return cancelAllWorkflows(getInternals(this), filter, options);
  }
  async retryFailedAll(
    filter: ListFilter,
    options: BulkOperationDryRunOptions,
  ): Promise<BulkOperationDryRunResult>;
  async retryFailedAll(
    filter: ListFilter,
    options?: BulkOperationCommitOptions,
  ): Promise<BulkRetryFailedResult>;
  async retryFailedAll(
    filter: ListFilter,
    options?: BulkOperationDryRunOptions | BulkOperationCommitOptions,
  ): Promise<BulkRetryFailedResult | BulkOperationDryRunResult> {
    // `LifecycleCallbacks` threaded through so `retryFailedWorkflow()`'s
    // checkpoint-absent fallback can replay a legacy `.`/`..` id via the
    // internal `startWorkflow()` entry point (WFT-95 issue 2 follow-up) —
    // see `runBulkFailedWorkflowRetry`'s doc comment (`bulk-operations-retry.ts`)
    // for why this is constructed here rather than imported by that module.
    return retryFailedAllWorkflows(
      getInternals(this),
      filter,
      options,
      this.#createLifecycleCallbacks(),
    );
  }
  /**
   * Resume one failed run in place, from its checkpoint, on the revision it is pinned to: the
   * operation that failed runs again, and every operation the checkpoint already holds is replayed
   * from it, never run again. The run keeps its id. Answers `not-failed` for a run in any other
   * status (a second retry of a run already running again included), `no-checkpoint` for a failed
   * run with nothing to resume from, and `not-found` for an unknown id; none of them changes
   * anything. Unlike {@link Engine.retryFailedAll}, it never starts a run again from its input.
   * Throws `WorkflowRevisionUnavailableError` when the run's pinned revision is not registered in
   * this process, and leaves the run failed.
   *
   * @example
   * ```ts
   * import { Engine } from '@lostgradient/weft';
   *
   * async function retry(engine: Engine, workflowId: string): Promise<boolean> {
   *   const outcome = await engine.retryFailed(workflowId);
   *   return outcome.status === 'retried';
   * }
   * void retry;
   * ```
   */
  async retryFailed(workflowId: string): Promise<RetryFailedWorkflowResult> {
    // Reactivation is engine-owned work, as `resume` is: the lease first, then the catalog.
    assertLeaseHeldForEngineWork(getInternals(this));
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    const outcome = await reactivateOneFailedWorkflow(getInternals(this), workflowId);
    if (outcome.status === 'retried') await this.resume(workflowId);
    return outcome;
  }
  async signalAll(
    filter: ListFilter,
    name: string,
    payload: unknown,
    options: BulkSignalAllDryRunOptions,
  ): Promise<BulkOperationDryRunResult>;
  async signalAll(
    filter: ListFilter,
    name: string,
    payload: unknown,
    options: BulkSignalAllCommitOptions,
  ): Promise<BulkSignalResult>;
  async signalAll(
    filter: ListFilter,
    name: string,
    payload?: unknown,
    options?: BulkOperationCommitOptions,
  ): Promise<BulkSignalResult>;
  async signalAll(
    filter: ListFilter,
    name: string,
    payloadOrOptions?: unknown,
    options?: BulkOperationDryRunOptions | BulkOperationCommitOptions,
  ): Promise<BulkSignalResult | BulkOperationDryRunResult> {
    if (options === undefined) {
      return signalAllWorkflows(getInternals(this), filter, name, payloadOrOptions);
    }
    return signalAllWorkflows(getInternals(this), filter, name, payloadOrOptions, options);
  }
  async deleteAll(
    filter: ListFilter,
    options: BulkOperationDryRunOptions,
  ): Promise<BulkOperationDryRunResult>;
  async deleteAll(
    filter: ListFilter,
    options?: BulkOperationCommitOptions,
  ): Promise<BulkDeleteResult>;
  async deleteAll(
    filter: ListFilter,
    options?: BulkOperationDryRunOptions | BulkOperationCommitOptions,
  ): Promise<BulkDeleteResult | BulkOperationDryRunResult> {
    return deleteAllWorkflows(
      getInternals(this),
      filter,
      (workflowId) =>
        cleanupWaitersFromTermination(
          getInternals(this),
          workflowId,
          this.#createTerminationCallbacks(),
        ),
      options,
    );
  }
  async tagAll(
    filter: ListFilter,
    tags: string[],
    options: BulkOperationDryRunOptions,
  ): Promise<BulkOperationDryRunResult>;
  async tagAll(
    filter: ListFilter,
    tags: string[],
    options?: BulkOperationCommitOptions,
  ): Promise<BulkTagResult>;
  async tagAll(
    filter: ListFilter,
    tags: string[],
    options?: BulkOperationDryRunOptions | BulkOperationCommitOptions,
  ): Promise<BulkTagResult | BulkOperationDryRunResult> {
    return tagAllWorkflows(getInternals(this), filter, tags, options);
  }
  async untagAll(
    filter: ListFilter,
    tags: string[],
    options: BulkOperationDryRunOptions,
  ): Promise<BulkOperationDryRunResult>;
  async untagAll(
    filter: ListFilter,
    tags: string[],
    options?: BulkOperationCommitOptions,
  ): Promise<BulkTagResult>;
  async untagAll(
    filter: ListFilter,
    tags: string[],
    options?: BulkOperationDryRunOptions | BulkOperationCommitOptions,
  ): Promise<BulkTagResult | BulkOperationDryRunResult> {
    return untagAllWorkflows(getInternals(this), filter, tags, options);
  }
  /**
   * Register a recurring schedule that starts a workflow on a cron expression or
   * fixed interval. Returns a {@link ScheduleHandle} for pausing, resuming,
   * updating, or cancelling the schedule.
   *
   * Two call forms:
   * - A {@link ScheduleDefinition} object: `engine.schedule({ workflow, cron, input })`.
   *   Carries the workflow (definition or type name), the `cron`/`every` spec,
   *   optional `input`, `id`, `overlapPolicy`, `backfill`, and `jitter`.
   * - Positional: `engine.schedule(type, input, spec, options?)` where `spec` is
   *   a cron string or a {@link ScheduleSpec} (`{ cron }` or `{ every }`).
   *
   * The {@link ScheduleOptions.overlap} policy governs what happens when a tick
   * fires while the previous run is still in flight.
   *
   * @example
   * ```ts
   * import { workflow, Engine } from '@lostgradient/weft';
   *
   * const engine = new Engine();
   * engine.register(workflow({ name: 'sweep' }).execute(async function* () { return 'ok'; }));
   *
   * // Definition form: every day at 09:00, skip a tick if the prior run is still running.
   * const handle = await engine.schedule({
   *   workflow: 'sweep',
   *   cron: '0 9 * * *',
   *   overlapPolicy: 'skip',
   * });
   * await handle.pause();
   * ```
   */
  async schedule<TInput>(definition: ScheduleDefinition<TInput>): Promise<ScheduleHandle>;
  async schedule(
    type: string,
    input: unknown,
    spec: string | ScheduleSpec,
    options?: ScheduleOptions,
  ): Promise<ScheduleHandle>;
  async schedule(
    typeOrDefinition: string | ScheduleDefinition,
    input?: unknown,
    spec?: string | ScheduleSpec,
    options?: ScheduleOptions,
  ): Promise<ScheduleHandle> {
    const internals = getInternals(this);
    assertLeaseHeldForEngineWork(internals);
    // Copy the metadata before the first await: the caller may change the object meanwhile.
    const snapshottedOptions = snapshotScheduleMetadata(options);
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    if (typeof typeOrDefinition === 'object') {
      return scheduleDefinitionFromInternals(internals, typeOrDefinition);
    }
    if (spec === undefined) {
      throw new Error(
        'A cron string or schedule spec must be provided when scheduling by workflow type.',
      );
    }
    return scheduleFromInternals(internals, typeOrDefinition, input, spec, snapshottedOptions);
  }
  async getSchedule(scheduleId: string): Promise<ScheduleSummary | null> {
    const normalizedScheduleId = coerceScheduleId(scheduleId, 'scheduleId');
    const loaded = await loadScheduleState(getInternals(this), normalizedScheduleId);
    return loaded ? toScheduleSummary(loaded.state) : null;
  }
  async listSchedules(filter?: ScheduleFilter): Promise<PaginatedResult<ScheduleSummary>> {
    return listSchedulesFromInternals(getInternals(this), filter);
  }
  async pauseSchedule(scheduleId: string, options?: ScheduleTransitionOptions): Promise<void> {
    const internals = getInternals(this);
    assertLeaseHeldForEngineWork(internals);
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    return pauseScheduleFromInternals(internals, scheduleId, options);
  }
  /** Atomically replace future input and status, retaining historic runs; paused unless explicitly activated. */
  async replaceScheduleInput(
    scheduleId: string,
    input: unknown,
    options: ScheduleTransitionOptions & { expectedRevision: number; status?: 'active' | 'paused' },
  ): Promise<void> {
    const internals = getInternals(this);
    assertLeaseHeldForEngineWork(internals);
    if (!isWorkflowCatalogReady(this as unknown as Engine))
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    return replaceScheduleInputFromInternals(internals, scheduleId, input, options);
  }
  async resumeSchedule(scheduleId: string, options?: ScheduleTransitionOptions): Promise<void> {
    const internals = getInternals(this);
    assertLeaseHeldForEngineWork(internals);
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    return resumeScheduleFromInternals(internals, scheduleId, options);
  }
  async cancelSchedule(scheduleId: string, options?: ScheduleTransitionOptions): Promise<void> {
    const internals = getInternals(this);
    assertLeaseHeldForEngineWork(internals);
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    return cancelScheduleFromInternals(internals, scheduleId, options);
  }
  async updateSchedule(
    scheduleId: string,
    newSpec: string | ScheduleSpec,
    options?: ScheduleUpdateOptions,
  ): Promise<void> {
    const internals = getInternals(this);
    assertLeaseHeldForEngineWork(internals);
    // Copy the metadata before the first await: the caller may change the object meanwhile.
    const snapshottedOptions = snapshotScheduleMetadata(options);
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    return updateScheduleFromInternals(internals, scheduleId, newSpec, snapshottedOptions);
  }
  /**
   * Skip one upcoming run of a schedule (COR-1829, COR-2018): the next, or any after it. Without
   * `options.occurrence` it is the next occurrence that would start a run (not always
   * {@link ScheduleSummary.nextFireAt}, which in a time zone can be the end of a daylight-saving gap
   * that fires nothing); an occurrence that is due but has not started a run (a jittered fire, one
   * inside the poll window, the next of a backfill catching up) is the next run, and one a late
   * tick will count as missed is not. The occurrence joins {@link ScheduleSummary.skippedOccurrences}
   * until the schedule moves past it, and the runs around it fire as usual. The skip is bookkeeping,
   * as a fire is: `revision`, `nextFireAt` and the timer stay as they are, so a tick in flight
   * honors it. `options.expectedRevision` guards it as it does a pause, and skipping an occurrence
   * already skipped changes nothing. A paused schedule's runs can be skipped too, counted from the
   * first after now (a pause keeps the skips, for when it is resumed); a cancelled schedule has no
   * run to skip and rejects.
   *
   * A fire is not a revision, so `expectedRevision` cannot tell a person that the run they were
   * looking at has started since. `options.occurrence` names the run to skip (milliseconds since
   * the epoch, as {@link ScheduleSummary.nextFireAt} is): it is compared inside the guarded write,
   * and a call naming anything other than an upcoming run (one a fire has passed, a time the cadence
   * does not start a run at) rejects with {@link ScheduleOccurrenceNotNextError} and writes nothing.
   * The revision is compared first. A schedule keeps at most
   * {@link SCHEDULE_SKIPPED_OCCURRENCE_LIMIT} skipped occurrences, and one more rejects.
   *
   * @example
   * ```ts
   * import { Engine, workflow } from '@lostgradient/weft';
   *
   * const engine = new Engine();
   * engine.register(workflow({ name: 'report' }).execute(async function* () { return 'ok'; }));
   * await engine.schedule('report', null, '0 9 * * *', { id: 'daily-report' });
   * await engine.skipNextScheduleOccurrence('daily-report');
   * engine[Symbol.dispose]();
   * ```
   */
  async skipNextScheduleOccurrence(
    scheduleId: string,
    options?: ScheduleSkipOptions,
  ): Promise<void> {
    const internals = getInternals(this);
    assertLeaseHeldForEngineWork(internals);
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    return skipNextScheduleOccurrenceFromInternals(internals, scheduleId, options);
  }
  /**
   * Take back the skip of one upcoming run (COR-2018): `options.occurrence`, one of
   * {@link ScheduleSummary.skippedOccurrences}, starts a run after all. Like a skip it is
   * bookkeeping that leaves `revision`, `nextFireAt` and the timer as they are, and
   * `options.expectedRevision` guards it. An upcoming occurrence that is not skipped changes
   * nothing; one that has already passed cannot be taken back and rejects with
   * {@link ScheduleOccurrenceNotNextError}, as does a cancelled schedule's.
   *
   * @example
   * ```ts
   * import { Engine, workflow } from '@lostgradient/weft';
   *
   * const engine = new Engine();
   * engine.register(workflow({ name: 'report' }).execute(async function* () { return 'ok'; }));
   * await engine.schedule('report', null, '0 9 * * *', { id: 'daily-report' });
   * const occurrence = (await engine.getSchedule('daily-report'))?.nextFireAt ?? 0;
   * await engine.skipNextScheduleOccurrence('daily-report', { occurrence });
   * await engine.unskipScheduleOccurrence('daily-report', { occurrence });
   * engine[Symbol.dispose]();
   * ```
   */
  async unskipScheduleOccurrence(
    scheduleId: string,
    options: ScheduleUnskipOptions,
  ): Promise<void> {
    const internals = getInternals(this);
    assertLeaseHeldForEngineWork(internals);
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    return unskipScheduleOccurrenceFromInternals(internals, scheduleId, options);
  }
  /**
   * Start one run of a schedule now (COR-1829), under its overlap policy: it starts, is queued behind
   * the running one, or is skipped, and the result says which. The run is not an occurrence of the
   * cadence, so `nextFireAt`, `lastFireAt` and `revision` stay as they are, and the run's schedule
   * metadata (`WorkflowServicesResolverScheduleInfo`) is `manual: true` with no `occurrence`. A paused
   * schedule can be run; a cancelled one rejects.
   *
   * @example
   * ```ts
   * import { Engine, workflow } from '@lostgradient/weft';
   *
   * const engine = new Engine();
   * engine.register(workflow({ name: 'report' }).execute(async function* () { return 'ok'; }));
   * await engine.schedule('report', null, '0 9 * * *', { id: 'daily-report' });
   * const result = await engine.triggerSchedule('daily-report');
   * console.log(result.outcome); // 'started'
   * engine[Symbol.dispose]();
   * ```
   */
  async triggerSchedule(scheduleId: string): Promise<ScheduleTriggerResult> {
    const internals = getInternals(this);
    assertLeaseHeldForEngineWork(internals);
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    return triggerScheduleFromInternals(
      internals,
      scheduleId,
      createScheduleCallbacksForEngine(this),
    );
  }
  /**
   * The occurrences a schedule missed, newest first (COR-1829): at most `options.limit` of the
   * {@link SCHEDULE_MISSED_FIRE_LIMIT} most recent. Resolves `null` when the schedule does not exist.
   *
   * @example
   * ```ts
   * import { Engine } from '@lostgradient/weft';
   *
   * const engine = new Engine();
   * const rows = await engine.listScheduleMissedFires('daily-report', { limit: 10 });
   * console.log(rows); // null: no such schedule
   * engine[Symbol.dispose]();
   * ```
   */
  async listScheduleMissedFires(
    scheduleId: string,
    options?: { limit?: number },
  ): Promise<ScheduleMissedFire[] | null> {
    return listScheduleMissedFiresFromInternals(getInternals(this), scheduleId, options?.limit);
  }
  [HANDLE_RESULT_PROMISE](workflowId: string): Promise<unknown> {
    return getWorkflowResultPromiseFromInternals(getInternals(this), workflowId);
  }
  [ENGINE_PARKED_WORKFLOW_COUNT_FOR_TESTING](): number {
    return getInternals(this).parkedInlineWorkflows.size;
  }
  [ENGINE_SIGNAL_WAITER_COUNT_FOR_TESTING](): number {
    return getInternals(this).signalWaiters.size;
  }
  /**
   * Resolve once `workflowId` is waiting on a signal — immediately if it
   * already is. A workflow waits either through a registered signal waiter
   * (worker mode, race branches, or an inline run that must stay resident) or,
   * in inline mode, by parking on a top-level `waitForSignal` without one.
   * Settled by `notifySignalWaitReadyForTesting` (signals.ts), which
   * `registerSignalWaiter` and `parkInlineWorkflowAfterCheckpoint`
   * (inline-parking.ts) both call, or by engine disposal (disposal.ts).
   *
   * Unlike {@link ENGINE_WAIT_FOR_SLEEP_RESOLVER_FOR_TESTING}, this installs
   * no timer. Reaching a signal wait in worker mode means booting a real
   * Worker and running a turn, work whose duration tracks host load, so any
   * fixed budget here would be a latency assertion (COR-1330). A workflow
   * that never parks is a genuine hang, reported by the test runner's own
   * per-test timeout; the sleep seam keeps its bound only because its Service
   * Worker caller needs a diagnostic that beats that caller's own message
   * timeout.
   */
  async [ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING](workflowId: string): Promise<void> {
    const internals = getInternals(this);
    if (
      internals.signalWaitersByWorkflow.has(workflowId) ||
      internals.parkedInlineWorkflows.has(workflowId)
    ) {
      return;
    }

    const { promise, resolve } = Promise.withResolvers<void>();
    let waiters = internals.signalWaiterReadyWaitersForTesting?.get(workflowId);
    if (waiters === undefined) {
      waiters = new Set();
      internals.signalWaiterReadyWaitersForTesting?.set(workflowId, waiters);
    }
    waiters.add(resolve);
    return await promise;
  }
  /**
   * Resolve once `workflowId` is parked inline on a top-level `waitForSignal`
   * (it is in `parkedInlineWorkflows`) — immediately if it already is.
   * Settled by `parkInlineWorkflowAfterCheckpoint` (inline-parking.ts) when it
   * publishes the park marker, or by engine disposal (disposal.ts).
   *
   * Narrower than {@link ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING}, which
   * also resolves when a workflow registers a signal waiter, such as a
   * `ctx.race` branch's, before it ever parks. Like that seam, this installs no
   * timer: a workflow that never parks is a genuine hang, reported by the test
   * runner's own per-test timeout.
   */
  async [ENGINE_WAIT_FOR_PARKED_WORKFLOW_FOR_TESTING](workflowId: string): Promise<void> {
    const internals = getInternals(this);
    if (internals.parkedInlineWorkflows.has(workflowId)) return;

    const { promise, resolve } = Promise.withResolvers<void>();
    let waiters = internals.parkedWorkflowReadyWaitersForTesting?.get(workflowId);
    if (waiters === undefined) {
      waiters = new Set();
      internals.parkedWorkflowReadyWaitersForTesting?.set(workflowId, waiters);
    }
    waiters.add(resolve);
    return await promise;
  }
  [ENGINE_SLEEP_RESOLVER_COUNT_FOR_TESTING](): number {
    return getInternals(this).sleepResolvers.size;
  }
  async [ENGINE_WAIT_FOR_SLEEP_RESOLVER_FOR_TESTING](workflowId: string): Promise<void> {
    const internals = getInternals(this);
    if (internals.sleepResolversByWorkflow.has(workflowId)) return;

    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let waiters = internals.sleepResolverReadyWaitersForTesting?.get(workflowId);
    if (waiters === undefined) {
      waiters = new Set();
      internals.sleepResolverReadyWaitersForTesting?.set(workflowId, waiters);
    }
    waiters.add(resolve);

    // Only two things ever settle a waiter: registerSleepResolver() when the
    // generator reaches ctx.sleep() (operations-time.ts), and engine disposal
    // (disposal.ts). A workflow that goes terminal without ever sleeping, or
    // parks on a signal instead, settles neither — so this await has to be
    // bounded or it hangs silently for the life of the engine.
    const expiry = setTimeout(() => {
      const pendingWaiters = internals.sleepResolverReadyWaitersForTesting?.get(workflowId);
      if (pendingWaiters !== undefined) {
        pendingWaiters.delete(resolve);
        if (pendingWaiters.size === 0) {
          internals.sleepResolverReadyWaitersForTesting?.delete(workflowId);
        }
      }

      reject(
        new Error(
          `Timed out after ${SLEEP_RESOLVER_READY_WAIT_TIMEOUT_MS_FOR_TESTING}ms waiting for workflow "${workflowId}" to register a sleep resolver`,
        ),
      );
    }, SLEEP_RESOLVER_READY_WAIT_TIMEOUT_MS_FOR_TESTING);

    return await promise.finally(() => clearTimeout(expiry));
  }
  [ENGINE_SET_WORKER_TURN_TIMEOUT_RESOLVER_FOR_TESTING](
    resolver: (turn: { workflowId: string; kind: 'run' | 'resume' }) => number,
  ): void {
    const strategy = getInternals(this).strategy;
    if (strategy.setWorkflowTurnTimeoutResolverForTesting === undefined) {
      throw new Error('Worker turn timeout resolver is only available in Worker execution mode');
    }
    strategy.setWorkflowTurnTimeoutResolverForTesting(resolver);
  }
  async signal(workflowId: string, name: SignalDefinition): Promise<void>;
  async signal<TInput>(
    workflowId: string,
    name: SignalDefinition<TInput>,
    payload: TInput,
    options?: SignalDeliveryOptions,
  ): Promise<void>;
  async signal(
    workflowId: string,
    name: string,
    payload?: unknown,
    options?: SignalDeliveryOptions,
  ): Promise<void>;
  async signal(
    workflowId: string,
    nameOrDefinition: MessageName,
    payload?: unknown,
    options?: SignalDeliveryOptions,
  ): Promise<void> {
    return signalWorkflow(
      getInternals(this),
      workflowId,
      messageName(nameOrDefinition),
      payload,
      {
        loadWorkflowState: (id) => loadWorkflowState(getInternals(this), id),
        dispatchEvent: (event) => this.dispatchEvent(event),
        broadcast: (message) => this.#broadcast(message),
        getComposedInterceptor: () => getComposedWorkflowInterceptor(getInternals(this)),
        resumeParkedInlineWorkflow: (id) =>
          swallowPromiseRejection(
            resumeParkedInlineWorkflowFromInternals(
              getInternals(this),
              id,
              this.#createInlineParkingCallbacks(),
            ),
          ),
      },
      options,
    );
  }
  async update(
    workflowId: string,
    name: UpdateDefinition,
    payload?: void,
    options?: { timeout?: number },
  ): Promise<unknown>;
  async update<TInput, TOutput>(
    workflowId: string,
    name: UpdateDefinition<TInput, TOutput>,
    payload: TInput,
    options?: { timeout?: number },
  ): Promise<TOutput>;
  async update(
    workflowId: string,
    name: string,
    payload?: unknown,
    options?: { timeout?: number },
  ): Promise<unknown>;
  async update(
    workflowId: string,
    name: MessageName,
    payload?: unknown,
    options?: { timeout?: number },
  ): Promise<unknown> {
    return updateFromInternals(
      getInternals(this),
      workflowId,
      messageName(name),
      payload,
      options,
      this.#createUpdateCallbacks(),
    );
  }
  async query<TOutput>(workflowId: string, name: QueryDefinition<void, TOutput>): Promise<TOutput>;
  async query<TInput, TOutput>(
    workflowId: string,
    name: QueryDefinition<TInput, TOutput>,
    input: TInput,
  ): Promise<TOutput>;
  async query(workflowId: string, name: string, input?: unknown): Promise<unknown>;
  async query(
    workflowId: string,
    nameOrDefinition: MessageName,
    input?: unknown,
  ): Promise<unknown> {
    return queryWorkflow(getInternals(this), workflowId, messageName(nameOrDefinition), input);
  }
  async getStreamChunks(
    workflowId: string,
    key: string,
    options?: { after?: number },
  ): Promise<StoredStreamChunk[]> {
    return getStreamChunksFromInternals(getInternals(this), workflowId, key, options);
  }
  /**
   * Read a value a workflow offloaded with `ctx.offload(key, ...)` back out of
   * storage by `workflowId` + `key`.
   *
   * This is the external, post-completion reader for offloaded artifacts — the
   * missing sibling of {@link getStreamChunks} and {@link getEvents}. Offloaded
   * values survive normal completion (`completeWorkflow`/`failWorkflow` preserve
   * them) so a consumer can read a finished workflow's offloaded output after
   * `handle.result()` resolves. They are swept only when a workflow is
   * terminated, cancelled, or times out.
   *
   * @returns The decoded offload value, or `null` when no value is stored under
   *   that key (key was never written, workflow ID unknown, or artifact swept).
   *
   * @example
   * ```ts
   * import { Engine } from '@lostgradient/weft';
   *
   * async function readReport(engine: Engine, workflowId: string): Promise<unknown> {
   *   // `null` when the workflow offloaded nothing under this key, or after a
   *   // terminated workflow swept its output artifacts.
   *   return engine.getOffload(workflowId, 'report');
   * }
   * ```
   */
  async getOffload(workflowId: string, key: string): Promise<unknown> {
    return getOffloadFromInternals(getInternals(this), workflowId, key);
  }
  async fork(sourceWorkflowId: string, options?: ForkOptions): Promise<WorkflowHandle> {
    // Fork plants a new run (engine-owned work) — require the lease first so a
    // pre-recovery fork surfaces EngineLeaseNotHeldError rather than being
    // misreported as a deposition by the fenced commit. No-op for 'none'.
    assertLeaseHeldForEngineWork(getInternals(this));
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    return forkFromLifecycle(
      getInternals(this),
      sourceWorkflowId,
      options,
      this.#createLifecycleCallbacks(),
    );
  }
  /**
   * What {@link Engine.fork} would do with the same arguments, without doing it: the checkpoint
   * step it would start from, the steps it would keep and the steps it would run again, and
   * whether it would run on another revision. Nothing is written. A fork that would be refused is
   * refused here with the same error.
   */
  async previewFork(sourceWorkflowId: string, options?: ForkOptions): Promise<ForkPreview> {
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    return previewForkFromLifecycle(
      getInternals(this),
      sourceWorkflowId,
      options,
      this.#createLifecycleCallbacks(),
    );
  }
  /**
   * A fork and its source aligned step by step: for each durable step, the operation, label,
   * status, input and output on each side, with a step before the fork point marked `shared` and
   * carrying the source's entry on both sides. Pages by step (100 a page by default) with
   * `nextCursor`. Payload fields are redacted as `getTimeline` redacts them.
   *
   * Throws `CompareRequiresForkError` for a run that is not a fork, and the not-found error of
   * `get` when the fork or its source is gone.
   */
  async compare(forkWorkflowId: string, options?: CompareOptions): Promise<ForkComparison> {
    return compareForkFromInternals(getInternals(this), forkWorkflowId, options);
  }
  /**
   * Re-drive a workflow from its persisted checkpoint and return a live handle.
   * Accepts a workflow left `'running'` (e.g. recovered after a process restart)
   * or one explicitly `'suspended'` via {@link Engine.suspend} — a suspended
   * workflow is durably flipped back to `'running'` as part of resuming. Throws
   * if the workflow is in any other status (terminal, pending) or not found.
   */
  async resume(workflowId: string): Promise<WorkflowHandle> {
    // Resume reactivates a workflow (engine-owned advance) — require the lease
    // first so a pre-recovery resume surfaces EngineLeaseNotHeldError rather than
    // a deposition misreport from the fenced commit. No-op for 'none'.
    assertLeaseHeldForEngineWork(getInternals(this));
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    return resumeFromLifecycle(getInternals(this), workflowId, this.#createLifecycleCallbacks());
  }
  /**
   * Recover every running workflow found in storage. By default, recovery
   * fails before doing any resume work if a stored running workflow has no
   * registered workflow type on this engine.
   *
   * `acknowledgeUnknownWorkflowTypes` is a dangerous escape hatch for rolling
   * deploys or explicit operator storage repair.
   * When set, unknown workflow types are skipped and reported through
   * {@link WorkflowRecoverySkippedEvent}.
   *
   * A recovered workflow whose persisted version metadata no longer matches
   * its registered `WorkflowDefinition.version` is isolated per
   * {@link RecoverAllOptions.versionMismatchPolicy} (default `'fail-run'`):
   * only that workflow fails, and `recoverAll()` continues recovering its
   * siblings in the same call.
   */
  async recoverAll(options?: RecoverAllOptions): Promise<WorkflowHandle[]> {
    // Install a supplied hook before anything below can yield. Under
    // `ownership: 'workflow-lease'` the reclaim interval may already be running
    // with the hook passed to `Engine.create`, and a reclaim-driven resume that
    // lands during the awaits below must use this call's override, as documented.
    // Retained for a LATER same-engine reclaim (ADR 0002's recurring scan) to
    // reuse — see `onRecoveredWorkflowHook`'s doc on `EngineInternals` for why
    // a reclaim-driven resume must not silently skip this hook just because it
    // was installed here rather than passed to that reclaim's own call.
    if (options?.onRecoveredWorkflow !== undefined) {
      getInternals(this).onRecoveredWorkflowHook = options.onRecoveredWorkflow;
    }
    // Captured now: an overlapping `recoverAll()` may replace the shared field
    // while this call yields, and this call must keep running its own hook.
    const recoveredWorkflowHook = getInternals(this).onRecoveredWorkflowHook;
    // Run the `ownership: 'workflow-lease'` boot gates on the `new Engine()` +
    // `recoverAll()` construction path too, not just via `Engine.create` — ADR
    // 0002 is explicit that attaching them to `Engine.create` alone leaves a
    // direct-construction hole. Idempotent — a no-op when `Engine.create`
    // already ran the bootstrap.
    await this.#bootstrapOwnershipIfConfigured();
    // Acquire the ownership lease before recovery on the `new Engine()` +
    // `recoverAll()` boot path too, not just via `Engine.create`. Idempotent —
    // a no-op when `Engine.create` already acquired it. NOTE: a caller that
    // does `new Engine({ ownership: 'lease' })` then `engine.start(...)` WITHOUT
    // ever calling `recoverAll` still writes without holding the lease; the
    // lease is acquired only on the create/recover paths in Step 1. Use
    // `Engine.create` (or call `recoverAll` before accepting traffic) to be safe.
    await this.#acquireLeaseIfConfigured();
    // Recovery must never run on a torn-down engine. This is the single closing
    // guard for every disposal interleaving: a direct recoverAll() after dispose, a
    // concurrent waiter that resumes after `#acquireLeaseIfConfigured` resolved, and
    // the window where disposal + lease release land between the lease being acquired
    // and recovery starting. (The lease itself is Step-1 deploy ergonomics, not a
    // correctness backstop — but running recovery against disposed engine machinery
    // is a real defect regardless of the lease, so it is gated here at the entry.)
    if (getInternals(this).disposed) throw new EngineDisposedError();
    // Restore the durable workflow catalog (and drain any registrations
    // queued since the last drain) before recovery reads any workflow's
    // active revision.
    if (!isWorkflowCatalogReady(this as unknown as Engine)) {
      await ensureWorkflowCatalogReady(this as unknown as Engine);
    }
    // Reload durable async-activity tokens first so a callback that arrives
    // before (or during) workflow replay still resolves a parked activity.
    await recoverPendingAsyncActivities(getInternals(this));
    await recoverOrphanedScheduleTimers(getInternals(this));
    return recoverAllFromLifecycle(
      getInternals(this),
      this.#createLifecycleCallbacks(),
      recoveredWorkflowHook === undefined
        ? options
        : { ...options, onRecoveredWorkflow: recoveredWorkflowHook },
    );
  }

  /**
   * Complete a deferred activity out-of-band with `result`. The activity must
   * have parked itself via `ActivityContext.completeAsync()`; pass the durable
   * task token announced through the `activity:async-pending` event (or
   * persisted by your callback dispatcher). The parked workflow resumes as
   * though the activity had returned `result` inline. During recovery, a
   * completion that arrives after token recovery but before replay adopts the
   * workflow generator is buffered and delivered when replay reaches the same
   * async-activity token. Await `recoverAll()` before accepting callback traffic
   * when your application needs startup ordering to be fully deterministic.
   *
   * @throws {AsyncActivityTokenNotFoundError} when no pending activity matches
   * the token (unknown, or already completed/failed — tokens are single-use).
   */
  async completeAsyncActivity(token: string, result: unknown): Promise<void> {
    await completeAsyncActivityFromInternals(getInternals(this), token, result, {
      feedOperationResult: (
        workflowId,
        outcome,
        _originalReason,
        operationId,
        workflowExecutionToken,
      ) =>
        feedOperationResult(
          getInternals(this),
          workflowId,
          outcome,
          undefined,
          operationId,
          workflowExecutionToken,
        ),
      finalizeTimeline: (workflowId, status, output) =>
        finalizePendingTimelineEntry(getInternals(this), workflowId, status, output),
    });
  }

  /**
   * List a bounded page of durable async activities awaiting out-of-band
   * completion for one workflow. This reads storage directly, so callers can
   * recover tokens after a process restart before `recoverAll()` repopulates
   * the in-memory completion map.
   */
  async listPendingAsyncActivities(
    workflowId: string,
    options?: PendingAsyncActivityListOptions,
  ): Promise<PendingAsyncActivityPage> {
    return listPendingAsyncActivitiesFromInternals(getInternals(this), workflowId, options);
  }

  /**
   * Fail a deferred activity out-of-band with `error`. The error is thrown into
   * the workflow generator at the parked step — identical to an inline activity
   * that threw — so the workflow's own try/catch and any configured retry
   * policy apply unchanged. During recovery, a failure that arrives after token
   * recovery but before replay adopts the workflow generator is buffered and
   * delivered when replay reaches the same async-activity token. Await
   * `recoverAll()` before accepting callback traffic when your application needs
   * startup ordering to be fully deterministic.
   *
   * @throws {AsyncActivityTokenNotFoundError} when no pending activity matches
   * the token (unknown, or already completed/failed — tokens are single-use).
   */
  async failAsyncActivity(token: string, error: unknown): Promise<void> {
    await failAsyncActivityFromInternals(getInternals(this), token, error, {
      feedOperationResult: (
        workflowId,
        outcome,
        originalReason,
        operationId,
        workflowExecutionToken,
      ) =>
        feedOperationResult(
          getInternals(this),
          workflowId,
          outcome,
          originalReason,
          operationId,
          workflowExecutionToken,
        ),
      finalizeTimeline: (workflowId, status, output) =>
        finalizePendingTimelineEntry(getInternals(this), workflowId, status, output),
    });
  }
  async cancel(workflowId: string): Promise<CancelWorkflowResult> {
    return await cancelWorkflowFromTermination(
      getInternals(this),
      workflowId,
      this.#createTerminationCallbacks(),
    );
  }
  /**
   * What {@link Engine.cancel} would do for a workflow, without doing it: the run's current status
   * and whether a cancel would take effect (it is `pending`, `running` or `suspended`). Nothing is
   * written, no cancel handler runs and the run is not disturbed. Throws, as a cancel does, when
   * no workflow has the id.
   */
  async previewCancel(workflowId: string): Promise<CancelWorkflowDryRunResult> {
    return await previewCancelWorkflow(getInternals(this), workflowId);
  }
  /**
   * Suspend a running workflow without terminating it. The workflow transitions
   * to the non-terminal `'suspended'` status, keeps its durable checkpoint, and
   * is later resumable via {@link Engine.resume} (or `handle.resume()`). Unlike
   * {@link Engine.cancel}, this does not run cancel handlers and does not settle
   * the result promise — `handle.result()` stays pending until a later `resume()`
   * drives the run to completion.
   *
   * Suspension is client-driven preemption, so a suspended workflow is NOT
   * auto-recovered by {@link Engine.recoverAll}; resume it explicitly. Calling
   * `suspend` on a workflow that is not running (already terminal, or never
   * started) is a no-op.
   */
  async suspend(workflowId: string): Promise<void> {
    await suspendWorkflowFromTermination(
      getInternals(this),
      workflowId,
      this.#createTerminationCallbacks(),
    );
  }
  async timeout(workflowId: string): Promise<void> {
    await timeoutWorkflowFromTermination(
      getInternals(this),
      workflowId,
      this.#createTerminationCallbacks(),
    );
  }
  async get(workflowId: string): Promise<WorkflowState | null> {
    const state = await loadWorkflowState(getInternals(this), workflowId);
    if (
      state?.status === 'running' &&
      hasQueuedInlineWorkflowStart(getInternals(this), workflowId)
    ) {
      return { ...state, status: 'pending' };
    }
    return state;
  }
  /**
   * Read-only lookup by idempotency key: the state of the run that a {@link Engine.start} with
   * `options.idempotencyKey` created, or `null` when no start with that key has committed. It
   * answers a caller that cannot tell whether its start committed (a crash between the commit and
   * the caller's own receipt) without validating or starting anything, so it still answers when
   * the workflow's definition has since changed. The mapping is permanent: a terminal run is still
   * returned. Throws {@link IdempotencyKeyPurgedError} when the key was used but its run has been
   * purged, and `StartWorkflowValidationError` for a key a start would refuse.
   */
  async getByIdempotencyKey(idempotencyKey: string): Promise<WorkflowState | null> {
    return getRunByIdempotencyKeyFromLifecycle(getInternals(this), idempotencyKey);
  }
  /** Return the schedule occurrence that launched a workflow, when applicable. */
  async getScheduleProvenance(workflowId: string): Promise<WorkflowScheduleProvenance | null> {
    const bytes = await getInternals(this).storage.get(KEYS.scheduleRunLink(workflowId));
    if (bytes === null) return null;
    const metadata = decodeScheduleRunMetadata(bytes);
    if (metadata === null) return null;
    return {
      scheduleId: metadata.id,
      ...(metadata.occurrence === undefined ? {} : { occurrence: metadata.occurrence }),
      ...(metadata.manual === true ? { manual: true as const } : {}),
    };
  }
  /** Return durable post-terminal finalizer progress or outcome, when applicable. */
  async getFinalizerStatus(workflowId: string): Promise<WorkflowFinalizerStatus | null> {
    const internals = getInternals(this);
    const state = await loadWorkflowState(internals, workflowId);
    return getFinalizerStatusFromInternals(internals, workflowId, state);
  }
  /**
   * Return this process's last-known ownership-lease health.
   *
   * This is a synchronous diagnostic snapshot: it never performs a storage read
   * and therefore remains available to operator transports after a confirmed
   * deposition has detached the lease manager. Holder identifiers and timestamps
   * are present only while the manager still has its own last-written holder
   * record; a detached deposed engine reports the confirmed loss without
   * inventing successor details.
   */
  getLeaseHealth(): EngineLeaseHealth {
    return readEngineLeaseHealth(getInternals(this));
  }
  /**
   * Cross-process read of whether `workflowId`'s `ownership: 'workflow-lease'`
   * claim is currently live, read from the same durable `wf-owner-holder:<id>`
   * state {@link WorkflowClaimRegistry.takeover} fences its own writes
   * against — see {@link WorkflowClaimRegistry.holderStatus} for the exact
   * judgment and its staleness caveat. `undefined` when no claim record
   * exists for this workflow (never claimed, already released, terminal, or
   * the ownership mode is not `'workflow-lease'`) — the same "absent" shape
   * whether that is because nothing was ever claimed or because a live
   * process just released it a moment ago.
   */
  async claimHolder(workflowId: string): Promise<WorkflowClaimHolderStatus | undefined> {
    return getInternals(this).workflowClaimRegistry?.holderStatus(workflowId);
  }
  /**
   * Whether `handle`'s run settled with a terminal outcome another engine committed,
   * under `ownership: 'workflow-lease'`: the engine took the run's claim and finished
   * it, so {@link WorkflowHandle.result} reports the other engine's outcome, read from
   * the store, and this engine must not publish it again. A caller that publishes a
   * run's terminal outcome exactly once checks this after `result()` settles and
   * leaves publication to the committing engine.
   *
   * The answer comes from the terminal commit itself: each terminal write (complete,
   * fail, cancel, timeout) records the committing engine's ID, and the handle keeps
   * that ID when its `result()` settles. It is exact for every terminal outcome,
   * belongs to the run the handle awaited (a later `start-new` run under the same
   * workflow id never changes it), and reads no storage. A run whose id a `start-new`
   * replacement reused before this engine read its outcome rejects its `result()` and reports
   * `true`: the replacement purged the outcome, and only another engine can have ended the run.
   * `false` while the result is
   * unsettled or was never requested, when no committer was recorded (a result
   * settled without a terminal commit, or a record written before the engine
   * recorded one), and under every other ownership mode.
   */
  lostWorkflowClaim(handle: WorkflowClaimHandle): boolean {
    const engineId = getInternals(this).workflowClaimRegistry?.engineId;
    if (engineId === undefined) return false;
    // The run was replaced before this engine read its outcome, which only another engine can have
    // terminated; the replacement's committer says nothing about it.
    if (readHandleResultReplaced(handle)) return true;
    const committedBy = readHandleResultCommitter(handle);
    return committedBy !== undefined && committedBy !== engineId;
  }
  async getCurrentCheckpointStep(workflowId: string): Promise<number | null> {
    // Prefer the in-memory checkpoint: for a run live in this engine it is the
    // freshest cursor, ahead of the last durable commit. Fall back to the
    // persisted checkpoint so a recovered or cross-process-inspected run still
    // reports its durable step.
    const inMemory = getInternals(this).checkpoints.get(workflowId);
    if (inMemory !== undefined) {
      return inMemory.step;
    }
    const bytes = await getInternals(this).storage.get(KEYS.checkpoint(workflowId));
    if (bytes === null) {
      return null;
    }
    return deserializeCheckpoint(bytes).step;
  }
  async getAttributes(workflowId: string): Promise<Record<string, SearchAttributeValue> | null> {
    return getWorkflowAttributes(getInternals(this), workflowId);
  }
  async setAttributes(
    workflowId: string,
    attributes: Record<string, SearchAttributeValue>,
  ): Promise<void> {
    return setWorkflowAttributes(getInternals(this), workflowId, attributes);
  }
  async addTags(workflowId: string, ...tags: string[]): Promise<void> {
    return addWorkflowTags(getInternals(this), workflowId, ...tags);
  }
  async removeTags(workflowId: string, ...tags: string[]): Promise<void> {
    return removeWorkflowTags(getInternals(this), workflowId, ...tags);
  }
  async getEvents(workflowId: string): Promise<WorkflowEvent[]> {
    return getWorkflowEvents(getInternals(this), workflowId);
  }
  /**
   * The `ctx.log` lines a run logged that its log store still keeps, oldest first, with the
   * count of lines the per-run cap evicted (COR-1811). `step` narrows the read to the lines logged
   * before that durable step. Reads the store handed in as `EngineOptions.workflowLogs`, after
   * flushing its buffered tail; an engine created without one answers `{ lines: [], dropped: 0 }`.
   */
  async getLogs(
    workflowId: string,
    options?: { step?: number | undefined },
  ): Promise<WorkflowLogsResult> {
    return getWorkflowLogs(getInternals(this), workflowId, options);
  }
  async *replayWorkflowFeed(
    workflowId: string,
    selector: WorkflowFeedSelector,
    afterSequence: number,
  ): AsyncIterable<WorkflowFeedRecord> {
    yield* replayWorkflowFeed(getInternals(this), workflowId, selector, afterSequence);
  }
  async snapshotWorkflowFeedTail(
    workflowId: string,
    selector: WorkflowFeedSelector,
  ): Promise<number> {
    return snapshotWorkflowFeedTail(getInternals(this), workflowId, selector);
  }
  subscribeWorkflowFeedCommits(
    workflowId: string,
    selector: WorkflowFeedSelector,
    listener: WorkflowFeedListener,
  ): () => void {
    return subscribeWorkflowFeedCommits(getInternals(this), workflowId, selector, listener);
  }
  async listCheckpoints(workflowId: string): Promise<CheckpointSummary[]> {
    return listCheckpointHistory(getInternals(this), workflowId);
  }
  async getCheckpointAt(workflowId: string, step: number): Promise<CheckpointState | null> {
    return getCheckpointStateAt(getInternals(this), workflowId, step);
  }
  /**
   * Delete all but the newest `options.keepLast` checkpoint history entries
   * for `workflowId`, through the storage adapter directly.
   *
   * Safe to call on a terminal workflow. A no-op — `{ removed: 0, retained: 0
   * }`, never a throw — on a workflow with no checkpoint history entries,
   * including an unknown workflow id. Rejects with the storage adapter's own
   * error when a delete batch fails, and honors `options.signal`. The returned
   * `removed` count is the number of entries selected by this call for
   * deletion, not an independently confirmed count of keys deleted from
   * storage; concurrent overlapping prune calls can each count the same entry.
   * `retained` count is based on the history entries observed by this call and
   * excluded from its deletion plan; concurrent checkpoint writes or prunes can
   * change the actual number of entries in storage afterward.
   * Deleting history requires storage support for `conditionalBatch`. Each
   * batch rejects a concurrent workflow-generation change; earlier batches may
   * already have committed when a later batch rejects.
   */
  async pruneCheckpoints(
    workflowId: string,
    options: PruneCheckpointsOptions,
  ): Promise<PruneCheckpointsResult> {
    return pruneCheckpointsFromInternals(getInternals(this), workflowId, options);
  }
  async getTimeline(workflowId: string): Promise<WorkflowTimelineEntry[]> {
    return getWorkflowTimeline(getInternals(this), workflowId);
  }
  async replayTo(workflowId: string, step: number): Promise<WorkflowReplay | null> {
    return replayWorkflowToCheckpoint(getInternals(this), workflowId, step);
  }
  async listReviews(filter?: ReviewListFilter): Promise<ReviewListEntry[]> {
    return listReviewsFromInternals(getInternals(this), filter);
  }
  async getReview(workflowId: string, reviewId: string): Promise<ReviewRequest | null> {
    return getReviewFromInternals(getInternals(this), workflowId, reviewId);
  }
  async submitReview(reviewId: string, options: SubmitReviewOptions): Promise<void> {
    return submitReviewFromInternals(getInternals(this), reviewId, options, {
      dispatchEvent: this.dispatchEvent.bind(this),
    });
  }
  async getUpdateResult(updateId: string): Promise<import('../updates.ts').UpdateResponse | null> {
    return getUpdateResultFromInternals(getInternals(this), updateId);
  }
  /**
   * List the updates a workflow has received through the durable request path, newest first,
   * kept until the workflow is purged. See `UpdateHistoryEntry`.
   */
  async listUpdateHistory(
    workflowId: string,
    options?: { limit?: number; cursor?: string },
  ): Promise<import('../update-history.ts').UpdateHistoryPage> {
    return listUpdateHistoryFromInternals(getInternals(this), workflowId, options);
  }
  async submitCoordinatedUpdate(
    workflowId: string,
    name: string,
    payload?: unknown,
    options?: { timeout?: number; idempotencyKey?: string },
  ): Promise<CoordinatedUpdateResult> {
    return submitCoordinatedUpdateFromInternals(
      getInternals(this),
      workflowId,
      name,
      payload,
      options,
      this.#createUpdateCallbacks(),
    );
  }
  /**
   * Awaited engine shutdown. Equivalent to
   * `await engine[Symbol.asyncDispose]()` and useful in explicit signal handlers
   * where `await using` syntax cannot own the process lifetime directly.
   *
   * Under `ownership: 'lease'`, this is the explicit prompt-handoff primitive:
   * it drains queued inline starts, tears down in-memory write paths, and awaits
   * lease release before resolving. The returned boolean is `true` when no lease
   * needed release or the holder delete committed, and `false` when the delete
   * did not commit. Synchronous disposal remains immediate and can make the next
   * engine wait for `leaseTtl` if the process exits before its background release
   * completes.
   */
  async shutdown(): Promise<boolean> {
    if (this.#shutdownResult === null) {
      this.#shutdownResult = (async () => {
        await this[Symbol.asyncDispose]();
        const baseResult = this.#asyncDisposeResult;
        if (baseResult === null) {
          await getInternals(this).inFlightLeaseAcquire?.catch(() => {});
          return (await this.#synchronousDisposeResult) ?? true;
        }
        try {
          return await baseResult;
        } catch (error) {
          return error instanceof EngineDisposalError ? error.leaseReleased : true;
        }
      })();
    }
    return this.#shutdownResult;
  }

  /**
   * Synchronous teardown (`using engine = ...`). Pending inline launches that
   * have not yet run are **discarded**, not executed. When you need queued
   * starts to complete before teardown — or want a clean event loop with no
   * dangling deferred-launch macrotask — prefer {@link Engine[Symbol.asyncDispose]}
   * via `await using`.
   */
  [Symbol.dispose](): void {
    // Async disposal owns the complete drain → teardown → lease-release
    // sequence once it starts. A concurrent synchronous disposal must not abort
    // that drain or release its holder early.
    if (this.#asyncDisposeResult !== null) {
      void this.#asyncDisposeResult;
      return;
    }
    getInternals(this).workflowRefreshCoordinator?.assertSynchronousDisposeSafe();

    // Capture the lease manager before disposeEngine() detaches it (disposeEngine
    // only stops renewals — it does NOT release the holder, so each disposal path
    // releases exactly once). Fire the holder release best-effort: synchronous
    // disposal cannot await a storage round-trip.
    const leaseManager = getInternals(this).leaseManager;
    if (leaseManager !== null && leaseManager.currentEpochBytes() !== null) {
      process.emitWarning(
        'engine ownership lease disposed synchronously; lease release is fire-and-forget, ' +
          'so exiting before the release completes can make the next instance wait for leaseTtl. ' +
          'Use await engine.shutdown(), await using, or await engine[Symbol.asyncDispose]() for ' +
          'prompt rolling-deploy handoff.',
        ENGINE_LEASE_SYNCHRONOUS_DISPOSE_WARNING_NAME,
      );
    }
    // Stop and detach this engine's per-workflow claim renewal task the same
    // way: synchronous disposal cannot await the storage round-trips
    // `WorkflowClaimRegistry.releaseAll()` needs, so its release is
    // fire-and-forget too. `releaseAll()` never rejects (every per-workflow
    // failure is swallowed internally), so the `.catch` here is defense in
    // depth, not a load-bearing guard.
    const { registry: workflowClaimRegistry } = this.#detachWorkflowClaimOwnership();
    disposeEngine(getInternals(this), (event) => this.dispatchEvent(event));
    if (this.#synchronousDisposeResult === null) {
      this.#synchronousDisposeResult = leaseManager?.release() ?? Promise.resolve(true);
    }
    void this.#synchronousDisposeResult;
    void this.#releaseWorkflowClaimsBestEffort(workflowClaimRegistry);
  }
  /**
   * Async teardown (`await using engine = ...`). Drains pending inline launches
   * so each queued workflow completes its first turn before disposal, leaving no
   * deferred-launch macrotask to fire against torn-down state. The drain is
   * bounded (a pass cap and the abort signal); in the pathological case where it
   * cannot converge, anything still queued is discarded by the synchronous
   * teardown that always follows. Prefer this over the synchronous
   * {@link Engine[Symbol.dispose]} in async contexts and tests.
   */
  async #disposeAsyncWithLeaseResult(): Promise<boolean> {
    // Drain pending inline launches BEFORE synchronous disposal aborts the
    // signal (which would discard them). This makes a disposed engine leave no
    // dangling deferred-launch macrotask — the clean async teardown that lets
    // callers (and test runners) avoid manual macrotask draining.
    //
    // The drain runs in try/finally so synchronous disposal ALWAYS completes,
    // even if the drain rejects: a half-disposed engine (abort un-fired,
    // awaiters hung, channels open) is worse than the footgun this fixes.
    if (!getInternals(this).disposed) {
      // Capture the lease manager before in-memory teardown detaches it; release it
      // LAST (see below).
      const leaseManager = getInternals(this).leaseManager;
      let leaseReleased = true;
      let drainFailure: { error: unknown } | null = null;
      try {
        await drainQueuedInlineWorkflowStartsForEngine(this, {
          abortStartedWorkflows: true,
        });
      } catch (error) {
        drainFailure = { error };
      } finally {
        // Call disposeEngine DIRECTLY rather than this[Symbol.dispose](): the sync
        // path fires a best-effort release, which would double-release and race the
        // authoritative awaited release below. disposeEngine only aborts the engine
        // and tears down every workflow/activity/storage-writing path in memory
        // (and stops lease renewals) — it issues no storage writes itself. The
        // caller owns the storage lifecycle (`await using storage`), so storage
        // stays open and the awaited release below can still delete the holder.
        // Stop and detach this engine's per-workflow claim renewal task the same
        // way disposeEngine stops the global lease's renewals: synchronously,
        // before any awaited release.
        const { registry: workflowClaimRegistry } = this.#detachWorkflowClaimOwnership();
        disposeEngine(getInternals(this), (event) => this.dispatchEvent(event));
        // A scheduler tick already scanning storage outlives the synchronous teardown above, so
        // wait for it here: the caller closes its storage once this promise resolves, and a scan
        // still reading then fails on a closed pool (COR-1908).
        await getInternals(this).scheduler.stop();
        await getInternals(this).workflowRefreshCoordinator?.[Symbol.asyncDispose]();
        // A lease acquire may still be parked (waiting for handoff) when disposal
        // runs. disposeEngine() set `disposed` and stopped the manager, so the
        // parked acquire's wait loop exits (or, if it already committed a holder
        // this tick, its post-acquire `disposed` check releases it). Await it so
        // cleanup completes before we resolve — otherwise a holder it takes could
        // outlive dispose until TTL. A disposal-cancelled acquire now REJECTS
        // (EngineDisposedError) — that rejection is the intended outcome, not a
        // failure to surface, so swallow it here.
        await getInternals(this).inFlightLeaseAcquire?.catch(() => {});
        // Disposal does not cancel a purge already in flight (a retention
        // sweep's, or a `purge()`/`deleteAll()` call's). Settle the writes it
        // already issued so none lands after this promise or the lease handoff
        // below. Its pending reads are abandoned instead: storage calls cannot
        // be cancelled, and every purge write checks for disposal first.
        await flushWorkflowLogs(getInternals(this));
        await settleInFlightPurgeWrites(getInternals(this));
        // Clean deploy handoff: release the ownership lease as the LAST durable
        // action, AFTER queued starts have drained and all write paths are down, so
        // the incoming instance cannot acquire and recover while this one is still
        // writing. Awaiting makes `await using engine` a zero-overlap handoff, and
        // this is the single release on the async path. Idempotent if the parked
        // acquire's own `disposed`-branch already released.
        const releaseResult =
          this.#synchronousDisposeResult ?? leaseManager?.release() ?? Promise.resolve(true);
        leaseReleased = await releaseResult;
        // Best-effort per-workflow claim release: never let this block or fail
        // engine shutdown. `releaseAll()` never rejects (every per-workflow
        // failure is swallowed internally); the `.catch` here is defense in
        // depth against that contract ever changing, not a load-bearing guard.
        await this.#releaseWorkflowClaimsBestEffort(workflowClaimRegistry);
      }
      if (drainFailure !== null) {
        throw new EngineDisposalError(drainFailure.error, leaseReleased);
      }
      return leaseReleased;
    }
    this[Symbol.dispose]();
    await getInternals(this).scheduler.stop();
    await getInternals(this).inFlightLeaseAcquire?.catch(() => {});
    // An engine already disposed synchronously may still have purge writes in
    // flight; settle them here too (see the first-disposal branch above).
    await flushWorkflowLogs(getInternals(this));
    await settleInFlightPurgeWrites(getInternals(this));
    return (await this.#synchronousDisposeResult) ?? true;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#asyncDisposeResult === null) {
      this.#asyncDisposeResult = this.#disposeAsyncWithLeaseResult();
    }
    await this.#asyncDisposeResult;
  }
  get storage(): WeftStorage {
    return getInternals(this).storage;
  }
  get scheduler(): Scheduler {
    return getInternals(this).scheduler;
  }

  /**
   * Change the options in {@link EnginePatch} on this running engine, validating them exactly as
   * the constructor does and applying them all or none.
   *
   * A patch that fails validation is returned as `{ outcome: 'rejected' }`, never thrown, and
   * leaves every option and timer as it was. `schedulerPollIntervalMs` re-arms a running poll
   * timer, so the next poll lands one new interval from now; `retentionSweepInterval` clears an
   * armed retention-sweep timer and arms it again at the new interval. The other keys are read
   * where they are used, so they take effect on the next operation that reads them. A `retention`
   * patch arms the sweep when retention becomes configured and clears it when none is configured
   * any more, and leaves a running sweep timer alone. A patch with none of those keys touches no
   * timer.
   *
   * @throws {EngineDisposedError} After the engine is disposed, like every other engine method.
   *   Nothing is applied and no timer is armed.
   *
   * @example
   * ```ts
   * import { Engine } from '@lostgradient/weft';
   *
   * const engine = new Engine();
   * const result = engine.reconfigure({
   *   payloadSize: { maxBytes: 1_048_576 },
   *   schedulerPollIntervalMs: 250,
   * });
   * if (result.outcome === 'rejected') {
   *   console.error(result.message);
   * }
   * engine[Symbol.dispose]();
   * ```
   */
  reconfigure(patch: EnginePatch): EngineReconfigureResult {
    return reconfigureEngine(getInternals(this), patch, () => this.#ensureRetentionSweepInterval());
  }

  /**
   * Fire a single timer entry directly. Intended for external schedulers
   * (Service Worker, custom transports) that own timer dispatch but want
   * the engine to actually resume the workflow associated with the entry.
   *
   * Most users do not call this directly. The internal `Scheduler` invokes
   * the same code path automatically when its tick observes a due entry.
   *
   * @example
   * ```ts
   * import { Engine } from '@lostgradient/weft';
   * declare const externalEntry: import('@lostgradient/weft').TimerEntry;
   * const engine = new Engine();
   * await engine.fireTimer(externalEntry);
   * ```
   */
  async fireTimer(entry: TimerEntry): Promise<void> {
    await handleTimerFiredFromInternals(
      getInternals(this),
      entry,
      this.#createTimeOperationCallbacks(),
    );
  }
}

/**
 * `Engine` with its two chained-builder registration methods removed —
 * `register` and `registerWorkflows`, whose return type is itself
 * `Engine<NarrowedRegistry>` (see `register()`'s JSDoc: registering returns
 * "this same engine with the definition added to its phantom type
 * registry"). That self-reference is what makes `Engine` invariant in its
 * registry generics: a concretely narrowed `Engine<Concrete>` (e.g. from
 * `Engine.create({ workflows })`) is not structurally assignable to the
 * plain default `Engine<DefaultWorkflowRegistry>`, even though every other
 * member — including `start` and `startOrSignal`, whose *parameter* types
 * (not return types) reference `TWorkflows` but never produce another
 * `Engine<T>` — is not part of that recursive comparison.
 *
 * `start` and `startOrSignal` are deliberately KEPT (not omitted): hosted
 * transports genuinely call them at runtime (REST/JSON-RPC workflow starts,
 * MCP tool invocations) via `runtimeWorkflowEngine()`'s registry-erased
 * dynamic-name overload, so a value satisfying this type must still provide
 * them — a duck-typed engine substitute lacking `start` correctly fails to
 * satisfy `RegistryAgnosticEngine` (see this type's `.test-d.ts` coverage).
 *
 * Host-facing options that accept an already-constructed `Engine` without
 * needing the two chained-builder registration methods — `serve({ host: bunServerHost, engine })`,
 * the Service Worker helpers, the MCP session/HTTP/stdio surfaces — use this
 * type instead of the bare default `Engine`, so both `new Engine({ storage })`
 * and `Engine.create({ workflows })` are accepted without a call-site cast.
 * See #708.
 *
 * (`Engine<object, object>` looks like the obvious fix — the widest legal
 * instantiation of the registry generics — but TypeScript's structural check
 * on `register()`'s self-referential return type does not reliably resolve
 * that relationship: it can pass or fail for the identical `Engine<A>` /
 * `Engine<B>` pair depending on unrelated compilation context, such as other
 * files in the same program. Removing the registry-typed members entirely,
 * rather than widening their generic arguments, avoids the recursive
 * comparison altogether.)
 *
 * @example Retain an engine with a concrete workflow registry behind a host-facing type
 * ```ts
 * import { Engine, workflow, type RegistryAgnosticEngine } from '@lostgradient/weft';
 * import { MemoryStorage } from '@lostgradient/storage';
 *
 * const greeting = workflow({ name: 'greeting' }).execute(async function* () {
 *   return 'hello';
 * });
 *
 * const engine: RegistryAgnosticEngine = await Engine.create({
 *   storage: new MemoryStorage(),
 *   workflows: { greeting },
 * });
 *
 * void engine.start;
 * void engine.startOrSignal;
 * ```
 */
export type RegistryAgnosticEngine = Omit<Engine, 'register' | 'registerWorkflows'>;
