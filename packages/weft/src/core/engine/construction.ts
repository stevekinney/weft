import { MemoryStorage, type Storage as WeftStorage } from '../../embedded/storage/src/index.ts';
import { resolveEngineEnvironment } from '../../runtime/environment-configuration.ts';
import { CompressedStorage } from '../../storage/compressed-storage.ts';
import { ActivityWorkerDispatcher } from '../../workers/activity-worker-dispatcher.ts';
import { WorkerPool } from '../../workers/pool.ts';
import { optionalInlineDependencies } from '../inline-execution-strategy.context-options.ts';
import { InlineExecutionStrategy } from '../inline-execution-strategy.ts';
import type { ComposedWorkflowInterceptor, Interceptor } from '../interceptor.ts';
import type { RemoteActivityBroker } from '../remote-activity-broker.ts';
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_RETENTION_SWEEP_BATCH_SIZE,
  DEFAULT_RETENTION_SWEEP_INTERVAL_MS,
  type AnyActivityDefinition,
  type AnyWorkflowDefinition,
  type RegisteredWorkflowDefinition,
} from '../types.ts';
import type { WorkflowLogRecord } from '../types/workflow-log.ts';
import { WorkerExecutionStrategy } from '../worker-execution-strategy.ts';
import {
  DEFAULT_WORKER_PROTOCOL_MESSAGE_BYTES,
  DEFAULT_WORKER_TURN_TIMEOUT_MS,
  MIN_WORKER_PROTOCOL_MESSAGE_BYTES,
} from '../worker-protocol.ts';
import type {
  EngineConstructorOptions,
  ExecutionStrategyBundle,
  RegistrationEntry,
  ResolvedOptions,
} from './engine-internal-types.ts';
import { copyFinalizerMetadata } from './finalizer-metadata.ts';
import type { RecoverAllOptions } from './lifecycle.ts';
import { resolveBackgroundTaskMode, resolveOwnershipFields } from './ownership-options.ts';
import { EngineOwnedRemoteActivityBroker } from './remote-activity-broker.ts';
import {
  buildRevisionRealmExecutionStrategyBundle,
  resolveRevisionRealmExecutionForMode,
} from './revision-realm-execution-construction.ts';
import { resolveRunConcurrency } from './run-concurrency.ts';
import { resolvePayloadValidation, resolveSchemaPolicy } from './schema-policy.ts';
import { normalizeStorageSizeReportInterval } from './storage-size-report.ts';
import { declaredMapFields } from './used-activities.ts';
import {
  normalizeHistoryPolicy,
  normalizePayloadSizePolicy,
  normalizeRetentionDuration,
  normalizeRetentionPolicy,
} from './validation.ts';
export type KnownWorkflowNames<TWorkflows extends object> = Extract<keyof TWorkflows, string>;
declare const emptyWorkflowDefinitions: unique symbol;
declare const emptyActivityDefinitions: unique symbol;
export type EmptyWorkflowDefinitions = Record<string, never> & {
  readonly [emptyWorkflowDefinitions]: true;
};
export type EmptyActivityDefinitions = Record<string, never> & {
  readonly [emptyActivityDefinitions]: true;
};
export type EngineCreateRuntimeOptions = EngineConstructorOptions & {
  activities?: Record<string, AnyActivityDefinition> | undefined;
  workflows?: Record<string, AnyWorkflowDefinition> | undefined;
  recover?: boolean | undefined;
  acknowledgeUnknownWorkflowTypes?: boolean | undefined;
  startScheduler?: boolean | undefined;
  onRecoveredWorkflow?: RecoverAllOptions['onRecoveredWorkflow'] | undefined;
};
export type NormalizedWorkerExecutionConfiguration =
  | { mode: 'inline'; workerExecution: null }
  | {
      mode: 'worker';
      workerExecution: NonNullable<EngineConstructorOptions['workerExecution']>;
      // Worker mode is reachable only via explicit `workflowExecutionMode: 'worker'`,
      // which always applies the hardened defaults — these are never undefined and
      // the two guards are always on.
      workflowTurnTimeoutMs: number;
      maxProtocolMessageBytes: number;
      requireProtocolVersion: true;
      discardOnCancel: true;
    };
export function definitionEntries<TDefinition extends object>(
  definitions: Record<string, TDefinition> | undefined,
): Array<[string, TDefinition]> {
  return Object.entries(definitions ?? {});
}
export function typedEngineView(engine: object): never {
  // Cycle-breaking workaround. The runtime instance is the same Engine; the
  // declared return type is `never` so this module does not need to import
  // the Engine class from `./index.ts` (which itself imports from this
  // module — a runtime cycle). The public return type callers actually see
  // is produced entirely by `register`'s overload signatures in
  // `./index.ts` — this helper never inspects or returns anything
  // type-parameterized, so it takes no phantom type parameters of its own.
  // This helper is only invoked from inside `register`'s `unknown`-typed
  // implementation body, where `never` is assignable. Do not call from any
  // other context.
  return engine as never;
}
let didWarnOnMemoryStorageFallback = false;
export function readEnvironmentVariableFromSources(
  name: string,
  sources: {
    bunEnv?: Record<string, string | undefined> | undefined;
    processEnv?: Record<string, string | undefined> | undefined;
  },
): string | undefined {
  if (sources.bunEnv !== undefined) {
    return Object.hasOwn(sources.bunEnv, name) ? sources.bunEnv[name] : undefined;
  }
  if (sources.processEnv !== undefined) {
    return Object.hasOwn(sources.processEnv, name) ? sources.processEnv[name] : undefined;
  }
  return undefined;
}
/**
 * Whether to warn when an `Engine` falls back to {@link MemoryStorage}. Gated
 * to development so production never logs it: the explicit `development: true`
 * option, or the same environment signals as the other engine dev-warnings
 * (`WEFT_DEV_WARNINGS=1` / `NODE_ENV=development`). No test override is needed —
 * the gate is just an option plus two env vars, so tests drive it directly.
 */
function shouldWarnOnMemoryStorageFallback(options?: EngineConstructorOptions): boolean {
  return (
    options?.development === true ||
    resolveEngineEnvironment().weftDevWarnings ||
    resolveEngineEnvironment().nodeEnv === 'development'
  );
}

/** Test-only reset of the one-shot MemoryStorage-fallback warning latch. */
export function resetMemoryStorageFallbackWarningForTesting(): void {
  didWarnOnMemoryStorageFallback = false;
}

export function resolveEngineStorage(options?: EngineConstructorOptions): WeftStorage {
  // `?? null`-style coalescing: a `null` storage (untyped JS callers) falls back
  // just like `undefined`, matching the original `options?.storage ?? …` and the
  // `defaultTo` helper's documented behavior.
  const providedStorage = options?.storage ?? undefined;
  let baseStorage = providedStorage;
  if (baseStorage === undefined) {
    // No storage configured: workflow state lives only in memory and is lost
    // when the process exits. Warn in development so a first-time user who
    // crashes and restarts understands why their workflows vanished; stay
    // silent in production, where MemoryStorage may be a deliberate choice.
    // The latch keeps repeated Engine constructions from spamming the log.
    if (!didWarnOnMemoryStorageFallback && shouldWarnOnMemoryStorageFallback(options)) {
      didWarnOnMemoryStorageFallback = true;
      console.warn(
        '[weft] Engine started with no `storage` configured — falling back to MemoryStorage. ' +
          'Workflow state is held only in memory and is lost when the process exits, so a crash ' +
          'or restart discards every in-flight workflow. Pass a durable adapter (e.g. ' +
          'SQLiteStorage) via `new Engine({ storage })` for anything beyond tests and local dev. ' +
          '(This warning appears only in development.)',
      );
    }
    baseStorage = new MemoryStorage();
  }
  if (!options?.compression) return baseStorage;
  return new CompressedStorage(baseStorage, options.compression);
}

export function resolveEngineInterceptors(options?: EngineConstructorOptions): Interceptor[] {
  // Defensive copy: callers must not mutate the engine's interceptor list
  // after construction. Mutating the source array directly would bypass
  // the composed-interceptor cache invalidation in `addInterceptor`.
  return options?.interceptors ? [...options.interceptors] : [];
}

export function copyWorkflowDefinition(
  type: string,
  registration: RegistrationEntry,
): RegisteredWorkflowDefinition {
  return {
    type,
    version: registration.version,
    tags: registration.tags === undefined ? [] : [...registration.tags],
    ...(registration.description === undefined ? {} : { description: registration.description }),
    ...(registration.inputSchema === undefined ? {} : { inputSchema: registration.inputSchema }),
    ...(registration.outputSchema === undefined ? {} : { outputSchema: registration.outputSchema }),
    ...declaredMapFields(registration),
    ...(registration.searchAttributes === undefined
      ? {}
      : { searchAttributes: registration.searchAttributes }),
    ...(registration.concurrency === undefined ? {} : { concurrency: registration.concurrency }),
    ...copyFinalizerMetadata(registration.finalizer),
  };
}

export function resolveRetentionFields(
  options: EngineConstructorOptions | undefined,
): Pick<ResolvedOptions, 'retention' | 'retentionSweepIntervalMs' | 'retentionSweepBatchSize'> {
  return {
    retention: normalizeRetentionPolicy(options?.retention, 'options.retention'),
    retentionSweepIntervalMs:
      normalizeRetentionDuration(
        options?.retentionSweepInterval,
        'options.retentionSweepInterval',
      ) ?? DEFAULT_RETENTION_SWEEP_INTERVAL_MS,
    retentionSweepBatchSize:
      options?.retentionSweepBatchSize !== undefined
        ? Math.max(1, Math.floor(options.retentionSweepBatchSize))
        : DEFAULT_RETENTION_SWEEP_BATCH_SIZE,
  };
}

// `??` coerces both `undefined` and `null` to the default; destructuring
// defaults only fire on `undefined`. Using `??` here preserves the
// pre-refactor behavior for untyped JS callers that may pass an explicit
// `null` for an optional field. `defaultTo` keeps each defaulting expression
// at constant complexity, so the surrounding helpers stay under the
// per-function complexity ceiling.
function defaultTo<T>(value: T | null | undefined, fallback: T): T {
  return value ?? fallback;
}

function resolveBooleanDefaults(
  options: EngineConstructorOptions | undefined,
): Pick<ResolvedOptions, 'development' | 'broadcastEvents' | 'maintainWorkflowVisibilityIndexes'> {
  return {
    development: defaultTo(options?.development, false),
    broadcastEvents: defaultTo(options?.broadcastEvents, false),
    maintainWorkflowVisibilityIndexes: defaultTo(options?.maintainWorkflowVisibilityIndexes, false),
  };
}

export function resolveNumericDefaults(
  options: EngineConstructorOptions | undefined,
): Pick<
  ResolvedOptions,
  | 'checkpointHistory'
  | 'checkpointSizeWarningThreshold'
  | 'maxNestingDepth'
  | 'schedulerPollIntervalMs'
  | 'storageSizeReportIntervalMs'
> {
  return {
    checkpointHistory: defaultTo(options?.checkpointHistory, 10),
    checkpointSizeWarningThreshold: defaultTo(options?.checkpointSizeWarningThreshold, 65_536),
    maxNestingDepth: defaultTo(options?.maxNestingDepth, 10),
    schedulerPollIntervalMs:
      normalizePositiveSafeIntegerOption(
        options?.schedulerPollIntervalMs,
        'options.schedulerPollIntervalMs',
        DEFAULT_POLL_INTERVAL_MS,
      ) ?? DEFAULT_POLL_INTERVAL_MS,
    storageSizeReportIntervalMs: normalizeStorageSizeReportInterval(
      options?.storageSizeReportIntervalMs,
      'options.storageSizeReportIntervalMs',
      60_000,
    ),
  };
}

export function resolveHistoryFields(
  options: EngineConstructorOptions | undefined,
): Pick<ResolvedOptions, 'historyPolicy' | 'archiveAdapter' | 'payloadSizePolicy'> {
  return {
    historyPolicy: normalizeHistoryPolicy(options?.history, 'options.history'),
    archiveAdapter: options?.archive ?? null,
    payloadSizePolicy: normalizePayloadSizePolicy(options?.payloadSize, 'options.payloadSize'),
  };
}

/** Default heartbeat interval for the best-effort second-instance detector. */
const DEFAULT_SECOND_INSTANCE_HEARTBEAT_INTERVAL_MS = 15_000;

function resolveSecondInstanceFields(
  options: EngineConstructorOptions | undefined,
): Pick<ResolvedOptions, 'secondInstanceDetectionEnabled' | 'secondInstanceHeartbeatIntervalMs'> {
  const enabled = defaultTo(options?.detectSecondInstance, false);
  // The option is documented as "ignored when detection is disabled", so do NOT
  // validate it when detection is off — an invalid interval must not make an
  // off-by-default config fatal at construction. Only normalize (and thus
  // potentially throw) when detection is actually enabled.
  const intervalMs = enabled
    ? (normalizeRetentionDuration(
        options?.secondInstanceHeartbeatInterval,
        'options.secondInstanceHeartbeatInterval',
      ) ?? DEFAULT_SECOND_INSTANCE_HEARTBEAT_INTERVAL_MS)
    : DEFAULT_SECOND_INSTANCE_HEARTBEAT_INTERVAL_MS;
  return {
    secondInstanceDetectionEnabled: enabled,
    secondInstanceHeartbeatIntervalMs: intervalMs,
  };
}

/**
 * Resolve `EngineOptions.inlineLaunchScheduling` (COR-74). `'event-loop'`
 * (the default) is today's unchanged behavior; `'manual'` opts a test into
 * deterministically driving the inline launch queue via
 * {@link Engine.flushInlineLaunches} instead of a real macrotask.
 */
export function resolveInlineLaunchSchedulingMode(
  options: EngineConstructorOptions | undefined,
): ResolvedOptions['inlineLaunchSchedulingMode'] {
  const mode = options?.inlineLaunchScheduling ?? 'event-loop';
  if (mode !== 'event-loop' && mode !== 'manual') {
    throw new Error(
      'options.inlineLaunchScheduling must be "event-loop" or "manual" when provided',
    );
  }
  return mode;
}

export function resolveEngineOptions(
  storage: WeftStorage,
  options: EngineConstructorOptions | undefined,
  getNow: () => number,
): ResolvedOptions {
  return {
    storage,
    getNow,
    resolveWorkflowServices: options?.resolveWorkflowServices ?? null,
    onLog: options?.onLog ?? null,
    workflowLogs: options?.workflowLogs ?? null,
    workerStartOverrideSigningSecret: options?.workerStartOverrideSigningSecret ?? null,
    backgroundTaskMode: resolveBackgroundTaskMode(options),
    inlineLaunchSchedulingMode: resolveInlineLaunchSchedulingMode(options),
    schemaPolicy: resolveSchemaPolicy(options),
    payloadValidation: resolvePayloadValidation(options),
    ...resolveBooleanDefaults(options),
    ...resolveNumericDefaults(options),
    ...resolveRetentionFields(options),
    ...resolveHistoryFields(options),
    ...resolveSecondInstanceFields(options),
    ...resolveOwnershipFields(options),
    runConcurrency: resolveRunConcurrency(options),
  };
}
export function normalizeWorkerExecutionConfiguration(
  options: EngineConstructorOptions | undefined,
): NormalizedWorkerExecutionConfiguration {
  const workflowExecutionMode = normalizeWorkflowExecutionMode(options?.workflowExecutionMode);
  // Revision-realm mode is a third, disjoint strategy branch
  // (`createExecutionStrategyBundle` returns before ever reaching this
  // function for it) — never silently fall through to `inline` here, which
  // would mask a real "realm" request as the unhardened default.
  if (workflowExecutionMode === 'realm') {
    throw new Error(
      'normalizeWorkerExecutionConfiguration() does not handle workflowExecutionMode "realm"; ' +
        'use resolveRevisionRealmExecutionForMode() / createExecutionStrategyBundle() instead',
    );
  }
  const workerExecution = resolveWorkerExecutionForMode(options, workflowExecutionMode);
  if (!workerExecution) {
    return { mode: 'inline', workerExecution: null };
  }
  return normalizeWorkerModeConfiguration(workerExecution);
}

function normalizeWorkflowExecutionMode(
  value: unknown,
): EngineConstructorOptions['workflowExecutionMode'] {
  if (value === undefined || value === 'inline' || value === 'worker' || value === 'realm') {
    return value;
  }
  throw new Error(
    'options.workflowExecutionMode must be "inline", "worker", or "realm" when provided',
  );
}

function resolveWorkerExecutionForMode(
  options: EngineConstructorOptions | undefined,
  workflowExecutionMode: EngineConstructorOptions['workflowExecutionMode'],
): NonNullable<EngineConstructorOptions['workerExecution']> | null {
  if (workflowExecutionMode === 'inline') {
    if (options?.workerExecution !== undefined) {
      throw new Error(
        'options.workerExecution cannot be provided when workflowExecutionMode is "inline"',
      );
    }
    return null;
  }
  if (workflowExecutionMode === 'worker') {
    if (options?.workerExecution === undefined) {
      throw new Error('options.workerExecution is required when workflowExecutionMode is "worker"');
    }
    return options.workerExecution;
  }
  // `workflowExecutionMode: 'realm'` never reaches here:
  // `normalizeWorkerExecutionConfiguration()` throws before calling this
  // function for that mode, and `createExecutionStrategyBundle()` routes
  // realm mode through `buildRevisionRealmExecutionStrategyBundle()` (which
  // calls `assertNoWorkerExecutionForRealmMode()` itself) instead of this
  // one, so a `'realm'` branch here would be unreachable dead code.
  // Omitted mode defaults to inline. Worker execution is the hardened untrusted
  // posture and must be requested explicitly; providing workerExecution alone is
  // an error rather than a silent, weaker Worker selection.
  if (options?.workerExecution !== undefined) {
    throw new Error(
      'options.workflowExecutionMode must be "worker" when options.workerExecution is provided',
    );
  }
  return null;
}

function normalizeWorkerModeConfiguration(
  workerExecution: NonNullable<EngineConstructorOptions['workerExecution']>,
): NormalizedWorkerExecutionConfiguration {
  // Worker mode is reachable only via explicit `workflowExecutionMode: 'worker'`,
  // so it always applies the hardened turn-timeout and protocol-message defaults.
  // Validate any caller override (which may be undefined), then fall back to the
  // hardened default so both values are always a concrete `number`.
  const workflowTurnTimeoutMs =
    normalizePositiveSafeIntegerOption(
      workerExecution.workflowTurnTimeoutMs,
      'options.workerExecution.workflowTurnTimeoutMs',
      undefined,
    ) ?? DEFAULT_WORKER_TURN_TIMEOUT_MS;
  const maxProtocolMessageBytes =
    normalizePositiveSafeIntegerOption(
      workerExecution.maxProtocolMessageBytes,
      'options.workerExecution.maxProtocolMessageBytes',
      undefined,
    ) ?? DEFAULT_WORKER_PROTOCOL_MESSAGE_BYTES;
  if (maxProtocolMessageBytes < MIN_WORKER_PROTOCOL_MESSAGE_BYTES) {
    throw new Error(
      `options.workerExecution.maxProtocolMessageBytes must be at least ${MIN_WORKER_PROTOCOL_MESSAGE_BYTES}`,
    );
  }

  return {
    mode: 'worker',
    workerExecution,
    workflowTurnTimeoutMs,
    maxProtocolMessageBytes,
    requireProtocolVersion: true,
    discardOnCancel: true,
  };
}

function normalizePositiveSafeIntegerOption(
  value: unknown,
  fieldName: string,
  defaultValue: number | undefined,
): number | undefined {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${fieldName} must be a positive safe integer when provided`);
  }
  return value;
}

export function createExecutionStrategyBundle(parameters: {
  options: EngineConstructorOptions | undefined;
  getNow: () => number;
  maxNestingDepth: number;
  development: boolean;
  broadcastEvents: boolean;
  getRegistration: (workflowType: string, workflowId: string) => RegistrationEntry | undefined;
  /** Live accessor for registered workflow type names (WFT-28); registrations are still empty here. */
  listRegisteredWorkflowTypes: () => Iterable<string>;
  getComposedWorkflowInterceptor?: () => ComposedWorkflowInterceptor | null;
  resolveWorkflowType: (target: string | Function) => string;
  registerCancelHandler?: (workflowId: string, handler: () => Promise<void> | void) => () => void;
  recordFinalizerState?: (workflowId: string, value: unknown) => void;
  getWorkflowServices?: (workflowId: string) => unknown;
  getLogSink?: () => ((record: WorkflowLogRecord) => void) | undefined;
  /**
   * Synchronous accessor over `internals.workflowTypeByWorkflowId` (WFT-19) —
   * the durable revision pin `RevisionRealmExecutionStrategy` falls back to
   * when `startWorkflow()`'s own `revision` parameter is absent (a recovery
   * re-launch). Unused outside `workflowExecutionMode: 'realm'`.
   */
  getWorkflowRevisionPin?: (workflowId: string) => string | undefined;
}): ExecutionStrategyBundle {
  const {
    options,
    getNow,
    maxNestingDepth,
    development,
    broadcastEvents,
    getRegistration,
    listRegisteredWorkflowTypes,
    getComposedWorkflowInterceptor,
    resolveWorkflowType,
    registerCancelHandler,
    recordFinalizerState,
    getWorkflowServices,
    getLogSink,
    getWorkflowRevisionPin,
  } = parameters;
  const workflowExecutionMode = normalizeWorkflowExecutionMode(options?.workflowExecutionMode);
  // Validated unconditionally (not only for `'realm'` mode) so
  // `options.revisionRealmExecution` provided alongside `'inline'`/`'worker'`/
  // an omitted mode is rejected the same way `options.workerExecution`
  // provided alongside the wrong mode already is, rather than being
  // silently ignored.
  const revisionRealmExecution = resolveRevisionRealmExecutionForMode(
    options,
    workflowExecutionMode,
  );
  const realmBundle = buildRevisionRealmExecutionStrategyBundle(
    options,
    workflowExecutionMode,
    revisionRealmExecution,
    getWorkflowRevisionPin,
  );
  if (realmBundle) return realmBundle;
  const workerExecutionConfiguration = normalizeWorkerExecutionConfiguration(options);
  if (workerExecutionConfiguration.mode === 'worker') {
    const pool = new WorkerPool({
      workerUrl: workerExecutionConfiguration.workerExecution.workerUrl,
      createWorker: workerExecutionConfiguration.workerExecution.createWorker,
      concurrency: workerExecutionConfiguration.workerExecution.poolSize ?? 4,
      smol: workerExecutionConfiguration.workerExecution.smol ?? false,
    });
    // Resolve the host `onLog` sink once at construction — like the inline path, the
    // sink is fixed for the engine's life (`EngineOptions.onLog` has no setter). When
    // present, workers forward `ctx.log` records to the host instead of their console (#529).
    const logSink = getLogSink?.();
    const strategyOptions = {
      broadcastEvents,
      requireProtocolVersion: workerExecutionConfiguration.requireProtocolVersion,
      discardOnCancel: workerExecutionConfiguration.discardOnCancel,
      // Realm-ready handshake (WFT-28) is mandatory here for the same reason
      // requireProtocolVersion is above: host and worker are one package build.
      requireRealmReady: true,
      getExpectedWorkflowTypes: () => [...listRegisteredWorkflowTypes()],
      workflowTurnTimeoutMs: workerExecutionConfiguration.workflowTurnTimeoutMs,
      maxProtocolMessageBytes: workerExecutionConfiguration.maxProtocolMessageBytes,
      // Forwarded-log abuse counter (#545): the strategy uses the engine clock so the
      // flood window is deterministic in tests (no wall-clock sleeps). Thresholds use
      // the gate's generous defaults — not an operator-tunable surface.
      getNow,
      ...(logSink !== undefined && { onLog: logSink }),
    };
    return {
      strategy: new WorkerExecutionStrategy(pool, strategyOptions),
      inlineStrategy: null,
    };
  }
  const inlineStrategy = new InlineExecutionStrategy({
    getRegistration,
    getNow,
    maxNestingDepth,
    development,
    resolveWorkflowType,
    ...optionalInlineDependencies({
      getComposedWorkflowInterceptor,
      registerCancelHandler,
      recordFinalizerState,
      getWorkflowServices,
      getLogSink,
    }),
  });
  return { strategy: inlineStrategy, inlineStrategy };
}

export function createActivityWorkerDispatcher(
  activityExecution: EngineConstructorOptions['activityExecution'],
): ActivityWorkerDispatcher | null {
  if (!activityExecution || activityExecution.mode !== 'worker') return null;
  return new ActivityWorkerDispatcher(
    new WorkerPool({
      workerUrl: activityExecution.workerUrl,
      createWorker: activityExecution.createWorker,
      concurrency: activityExecution.poolSize ?? 4,
      smol: activityExecution.smol ?? false,
    }),
  );
}

/**
 * Build the engine's `RemoteActivityBroker` for `activityExecution: { mode:
 * 'remote' }` (COR-152), or `null` for every other mode. Defaults to the
 * storage-backed {@link EngineOwnedRemoteActivityBroker}; a caller-supplied
 * `broker` (a recording or poison test double) is used verbatim instead —
 * see `ActivityExecutionOptions`'s `mode: 'remote'` doc comment.
 *
 * `dispatchRemoteActivityQueuedEvent` is threaded in rather than closed over
 * an `Engine` instance so this stays a plain, engine-instance-agnostic
 * builder, matching `createActivityWorkerDispatcher` and
 * `createInlineExecutionStrategy` above.
 */
export function createRemoteActivityBroker(
  activityExecution: EngineConstructorOptions['activityExecution'],
  storage: WeftStorage,
  dispatchRemoteActivityQueuedEvent: (
    operationId: string,
    workflowId: string,
    queue: string,
  ) => void,
): RemoteActivityBroker | null {
  if (!activityExecution || activityExecution.mode !== 'remote') return null;
  return (
    activityExecution.broker ??
    new EngineOwnedRemoteActivityBroker(
      storage,
      {
        ...(activityExecution.queue !== undefined ? { queue: activityExecution.queue } : {}),
        ...(activityExecution.visibilityTimeoutMilliseconds !== undefined
          ? { visibilityTimeoutMilliseconds: activityExecution.visibilityTimeoutMilliseconds }
          : {}),
        ...(activityExecution.retryPolicy !== undefined
          ? { retryPolicy: activityExecution.retryPolicy }
          : {}),
      },
      dispatchRemoteActivityQueuedEvent,
    )
  );
}
