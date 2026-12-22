import type { Storage as WeftStorage } from '../../embedded/storage/src/index.ts';
import type { AlertingOptions } from '../../alerting/types.ts';
import type { WorkerStartOverridePreview } from '../../worker/start-override-preview.ts';
import type { CompressionOptions } from '../compression.ts';
import type { Interceptor } from '../interceptor.ts';
import type { RemoteActivityBroker } from '../remote-activity-broker.ts';
import type { WorkflowLogStore } from '../workflow-log-store.ts';
import type { ArchiveAdapter } from './archive-adapter.ts';
import type { EngineRunConcurrencyOptions } from './engine-run-concurrency-options.ts';
import type { EngineSchemaPolicyOptions } from './engine-schema-policy-options.ts';
import type { HistoryPolicy } from './history-policy.ts';
import type { PayloadSizePolicy } from './payload-size-policy.ts';
import type { Duration, RetentionPolicy, RetryPolicy } from './retry-retention.ts';
import type { SearchAttributeValue } from './search-attributes.ts';
import type { Serializer } from './serializer.ts';
import type {
  WorkflowServicesResolution,
  WorkflowServicesResolverInfo,
} from './services-resolution.ts';
import type { WorkflowLogRecord } from './workflow-log.ts';
import type { WorkflowVisibilityIndexOptions } from './workflow-visibility-index-options.ts';
// ---------------------------------------------------------------------------
// Start options for engine.start()
// ---------------------------------------------------------------------------
/**
 * Options accepted by `engine.start(type, input, options?)`.
 *
 * Every field is optional. `id` lets you specify your own workflow ID;
 * `idempotencyKey` enforces at-most-once starts (a repeated key returns the
 * existing run instead of starting a second, even after it reaches a terminal
 * state); `executionTimeout` caps wall-clock time; `startAt`/`startAfter` defer
 * execution; `tags` and `searchAttributes` make the workflow discoverable
 * via filters. `id` and `idempotencyKey` are mutually exclusive — idempotency
 * assigns its own generated id and dedups through the key.
 *
 * This is the shared base accepted by every start-like surface. `engine.start`
 * specifically accepts the wider {@link StartWorkflowOptions}, while
 * `engine.startOrSignal` accepts {@link StartOrSignalOptions}.
 *
 * The `idempotencyKey` mapping is durable and permanent: it survives the run
 * reaching a terminal state, so repeat calls keep returning the same handle. When
 * the workflow record is purged or swept by retention the mapping itself survives
 * (purge does not touch the `start-idem:` keyspace) but now points at a gone run;
 * a call with that spent key throws {@link IdempotencyKeyPurgedError} (mapped to
 * HTTP 409 over REST/JSON-RPC) rather than silently starting a new run.
 *
 * Both `LocalClient.start` and `HttpClient.start` forward `idempotencyKey` and
 * `searchAttributes` to the server, so single-execution semantics hold across
 * transports. Idempotent start requires a storage backend with `conditionalBatch`.
 *
 * @example Start a delayed workflow with tags and search attributes
 * ```ts
 * import { workflow, Engine, type StartOptions } from '@lostgradient/weft';
 *
 * const engine = new Engine();
 * engine.register(
 *   workflow({ name: 'greet' }).execute(async function* () {
 *     return 'hi';
 *   }),
 * );
 *
 * const options: StartOptions = {
 *   id: 'greeting-2026-04-29',
 *   startAfter: '5m',
 *   tags: ['nightly', 'ops'],
 *   searchAttributes: { customerId: 'acme' },
 * };
 * const handle = await engine.start('greet', null, options);
 * void handle;
 * ```
 */
export interface StartOptions<TServices = unknown> {
  id?: string;
  idempotencyKey?: string;
  executionTimeout?: Duration;
  startAt?: number;
  startAfter?: Duration;
  tags?: string[];
  searchAttributes?: Record<string, SearchAttributeValue>;
  workerStartOverridePreview?: WorkerStartOverridePreview;
  workerStartOverrideSigningSecret?: string;
  /**
   * Host-supplied, per-run capabilities exposed to the workflow body as
   * `ctx.services` (live clients, closures, tool registries). The value is
   * **never checkpointed**; on a fresh-process recovery it is re-provided by the
   * engine's {@link EngineOptions.resolveWorkflowServices} resolver before the
   * generator advances.
   *
   * Inline execution mode only. Passing `services` under
   * `workflowExecutionMode: 'worker'` throws at `engine.start()`, because a
   * non-serializable value cannot cross to a Worker.
   */
  services?: TServices;
  /**
   * When `false`, `engine.start()` resolves only after the workflow has begun
   * executing (its generator has been driven its first turn), not merely after
   * the initial state is persisted. The default (`true`) returns a handle as
   * soon as state is written and queues execution onto a macrotask, so a caller
   * cannot assume the run is live without a round-trip. Use `defer: false` when a
   * caller — or a test — must rely on the run being live immediately after
   * `await engine.start(...)`. If the body throws on its first turn, `start()`
   * still resolves; observe the failure via `handle.result()`. Inline mode only;
   * throws at `engine.start()` under `workflowExecutionMode: 'worker'` or with a
   * delayed start (`startAt`/`startAfter`), neither of which has liveness to await.
   */
  defer?: boolean;
}

/**
 * Options accepted by `engine.start(type, input, options?)` — the shared
 * {@link StartOptions} plus the start-only `onTerminalConflict` policy.
 *
 * `onTerminalConflict` lives here, not on {@link StartOptions}, so
 * `weft.workflows.start` stays non-restart-capable over REST/JSON-RPC and keeps
 * its `destructive: false` operation contract. `ctx.startChild` also rejects the
 * policy because it re-attaches to an existing run by id on replay. The
 * signal-with-start surface accepts its own narrower
 * {@link StartOrSignalOptions.onTerminalConflict} policy.
 */
export interface StartWorkflowOptions<TServices = unknown> extends StartOptions<TServices> {
  /**
   * What `engine.start()` does when the supplied `id` already belongs to a run
   * that has reached a **terminal** state (`completed` | `failed` | `cancelled`
   * | `timed-out`). This is Weft's equivalent of Temporal's
   * `WorkflowIdReusePolicy.ALLOW_DUPLICATE`, for the common case of a periodic
   * job keyed by a stable id (e.g. `reconcile:installation-42`) whose previous
   * run has already finished.
   *
   * - `'error'` (default): preserve the existing contract — a duplicate id always
   *   throws {@link WorkflowAlreadyExistsError}, terminal or not.
   * - `'start-new'`: if the prior run under this id is terminal, purge it (while
   *   holding the in-process start reservation, the same teardown as
   *   `engine.purge`, sweeping every key the run owns) and start a fresh run in
   *   its place; if the prior run is still **non-terminal** (running/pending),
   *   throw {@link WorkflowAlreadyExistsError} unchanged — `'start-new'` never
   *   displaces a live run.
   *
   * Requires an explicit `id` (the policy only makes sense for a caller-chosen,
   * reusable id) and is mutually exclusive with `idempotencyKey` (whose mapping
   * is permanent and at-most-once — restarting under it would violate that
   * contract). The previous run's durable record is gone after a `'start-new'`
   * restart, so a {@link WorkflowHandle} held against the old id resolves to the
   * fresh run for every method (`result()`, `snapshot()`, status), because handles
   * are id-scoped, not run-attempt-scoped. The restart holds the same in-process
   * start reservation as a normal start, so two concurrent `'start-new'` calls for
   * one id cannot both win — the loser sees {@link WorkflowAlreadyExistsError}.
   */
  onTerminalConflict?: 'error' | 'start-new';
}

/**
 * Options accepted by `engine.startOrSignal(type, input, signal, options?)` —
 * the shared {@link StartOptions} plus the restart-capable
 * `onTerminalConflict` policy for terminal stable ids.
 *
 * `onTerminalConflict: 'start-new'` is intentionally narrower here than on
 * `engine.start`: it requires an explicit `id`, requires `signal.signalId`, and
 * remains mutually exclusive with `idempotencyKey`. That preserves permanent
 * start-idempotency mappings while giving callers with a deterministic stable id
 * and deterministic signal id a single signal-with-start API for re-sync style
 * workflows.
 *
 * @example
 * ```ts
 * import type { StartOrSignalOptions } from '@lostgradient/weft';
 *
 * const options: StartOrSignalOptions = {
 *   id: 'github:installations:42:sync',
 *   onTerminalConflict: 'start-new',
 * };
 * void options;
 * ```
 */
export interface StartOrSignalOptions<TServices = unknown> extends StartOptions<TServices> {
  /**
   * What `engine.startOrSignal()` does when the supplied `id` already belongs to
   * a terminal run.
   *
   * - `'error'` (default): preserve the existing contract — a terminal target
   *   throws {@link StartOrSignalConflictError}.
   * - `'start-new'`: if the prior run is terminal, purge it through the same
   *   terminal-replacement path as `engine.start(..., { onTerminalConflict:
   *   'start-new' })`, then start a fresh run and deliver the initial signal in
   *   the create batch. Non-terminal targets are still signalled, not replaced.
   *
   * Requires `options.id` and `signal.signalId`. Mutually exclusive with
   * `options.idempotencyKey`.
   */
  onTerminalConflict?: 'error' | 'start-new';
}

/**
 * Options for {@link Engine.fork}. Controls which checkpoint step to fork
 * from; defaults to the latest persisted checkpoint when omitted.
 *
 * @example
 * ```ts
 * import { workflow, Engine, type ForkOptions } from '@lostgradient/weft';
 *
 * const engine = new Engine();
 * engine.register(workflow({ name: 'process' }).execute(async function* () { return 'done'; }));
 *
 * const original = await engine.start('process', null);
 * await original.result();
 *
 * const options: ForkOptions = { fromStep: 2 };
 * const forked = await engine.fork(original.id, options);
 * void forked;
 * ```
 */
export interface ForkOptions {
  fromStep?: number;
  /**
   * Fork against a DIFFERENT installed revision than the source run's own
   * pin (WFT-21) — an explicit, validated opt-in for diagnostic use (e.g.
   * "does this input fail on v1 or only on v2?"). Omitted (the default):
   * the fork resolves and persists the source run's own
   * {@link import('./state.ts').WorkflowState.revision} — differences from
   * input or history choices only, never a silently different code
   * revision.
   *
   * Validated before any checkpoint is read: for an eager-registered type,
   * `revision` must exactly equal the revision this process loaded (its
   * only option); for a dynamic-source type, it must name one of this
   * process's currently registered, resolvable candidates. Either mismatch
   * throws {@link import('../engine/revision-errors.ts').WorkflowRevisionUnavailableError}
   * (`reason: 'not-registered'`). A semver-incompatible target `version`
   * still throws {@link import('../versioning.ts').VersionMismatchError} —
   * an explicit revision never bypasses ordinary compatibility checking.
   */
  revision?: string;
}

// ---------------------------------------------------------------------------
// Engine configuration
// ---------------------------------------------------------------------------

/**
 * Configuration options for the {@link Engine} constructor.
 *
 * All fields are optional. Common overrides include `storage`, `retention`,
 * `development`, `serializer`, `compression`, `workflowExecutionMode`,
 * `workerExecution`, and `alerts`.
 *
 * @example
 * ```ts
 * import { Engine } from '@lostgradient/weft';
 * const engine = new Engine({ development: true });
 * ```
 */
export interface EngineOptions<TServices = unknown>
  extends WorkflowVisibilityIndexOptions, EngineSchemaPolicyOptions, EngineRunConcurrencyOptions {
  storage?: WeftStorage;
  development?: boolean;
  workerStartOverrideSigningSecret?: string;
  /**
   * Select how engine-owned periodic work is driven. The default `'automatic'`
   * profile starts in-process intervals for update-response cleanup, configured
   * retention sweeps, alert re-evaluation, and the durable-timer scheduler used
   * by {@link Engine.create}. Use `'manual'` in runtimes such as Cloudflare
   * Durable Objects where the host must wake the engine through alarms or Cron
   * triggers, then call {@link Engine.runMaintenance} from each wake-up.
   *
   * Manual mode rejects interval-dependent ownership and second-instance
   * detection options instead of silently starting background work.
   */
  backgroundTasks?: 'automatic' | 'manual';
  /**
   * Select how a queued inline workflow's first turn (and any turn deferred
   * behind it) gets flushed (COR-74). The default `'event-loop'` profile is
   * today's unchanged behavior: the engine schedules a flush via a
   * `MessageChannel` `postMessage` (falling back to `setTimeout(0)` when
   * `MessageChannel` is unavailable), constructed once when an inline
   * strategy is set. Both are real event-loop macrotasks with no fake-timer
   * injection point.
   *
   * Use `'manual'` for deterministic tests: the engine never constructs that
   * channel and never self-schedules a flush — a queued start only advances
   * when the caller explicitly calls {@link Engine.flushInlineLaunches}. This
   * drives the exact same code path the scheduled flush uses (no step
   * execution is skipped or stubbed), so a multi-step inline workflow can run
   * to completion under fake timers with no real macrotask.
   */
  inlineLaunchScheduling?: 'event-loop' | 'manual';
  serializer?: Serializer;
  retention?: RetentionPolicy;
  retentionSweepInterval?: Duration;
  retentionSweepBatchSize?: number;
  /**
   * Enable a best-effort, warn-only detector for a SECOND engine instance writing
   * to the same durable store — a smoke alarm for singleton misconfiguration (an
   * autoscaler above one replica, or overlapping rolling deploys). Default `false`.
   * This is **liveness, not fencing**: it never blocks boot, gates recovery, or
   * prevents duplicate execution — enforce one instance at the infrastructure layer
   * (one replica + a `Recreate` deploy, or a single systemd unit). When enabled,
   * each engine writes a periodic heartbeat and warns (`process.emitWarning`) when
   * it sees another instance's heartbeat advancing while it runs. The periodic
   * writes are an ongoing cost, so leave it off unless you want the backstop.
   */
  detectSecondInstance?: boolean;
  /**
   * Heartbeat interval for {@link EngineOptions.detectSecondInstance} (default
   * `15s`). A foreign heartbeat must advance across two intervals before warning,
   * so this also sets how long a deploy overlap must last before it warns — keep it
   * well above your deploy drain window. Ignored when detection is disabled.
   */
  secondInstanceHeartbeatInterval?: Duration;
  /**
   * Single-writer ownership posture over the shared durable store. Default
   * `'none'` — the engine recovers immediately at boot and relies on
   * infrastructure (one replica + a `Recreate` deploy) for mutual exclusion.
   *
   * `'lease'` opts into a storage-keyed ownership lease: at boot the engine
   * acquires the lease (waiting, up to {@link EngineOptions.leaseWaitTimeout}, if
   * another instance still holds it) **before** recovering, renews it on a
   * heartbeat, and releases it on dispose. This turns a rolling deploy into a
   * clean handoff — the incoming instance parks until the outgoing one releases
   * (or its lease expires), so the two never recover concurrently.
   *
   * Requires a storage backend with the `conditionalBatch` capability (every
   * durable recovery backend already provides it).
   *
   * **Step-1 acquisition boundary.** The lease is acquired on the standard boot
   * paths — `Engine.create()` and `Engine.recoverAll()` (so `new Engine({ ownership:
   * 'lease' })` followed by `recoverAll()` acquires it too). It is **not** yet
   * acquired on a first durable write, so a `new Engine({ ownership: 'lease' })`
   * that calls `engine.start(...)` *without* ever calling `recoverAll()` will write
   * without holding the lease. Use `Engine.create()` (or call `recoverAll()` before
   * accepting traffic) so acquisition runs before any write.
   *
   * **Lease alone is deploy ergonomics, not a correctness guarantee.** It
   * prevents the *new* instance from recovering early; it does not by itself stop
   * a stalled *old* instance (e.g. a long GC pause past the lease TTL) from
   * writing after its lease expired. Epoch fencing of durable writes is what
   * closes that gap. Keep infrastructure-level single-instance enforcement as the
   * real control.
   *
   * `'workflow-lease'` (ADR 0002) fences execution per workflow instead of the
   * whole store, so multiple engines may share one durable store. Mutually
   * exclusive with `'lease'` (enforced across processes via a store-wide
   * marker) and rejected with `detectSecondInstance: true`; unlike `'lease'`,
   * compatible with `backgroundTasks: 'manual'` via `runMaintenance()`.
   */
  ownership?: 'none' | 'lease' | 'workflow-lease';
  /**
   * Lease time-to-live for `ownership: 'lease'` (default `30s`). A holder renews
   * well within this window; once it lapses without renewal, a waiting instance
   * may steal the lease. Must comfortably exceed the renewal interval plus the
   * worst-case GC pause, clock skew, and storage round-trip. Ignored when
   * `ownership` is not `'lease'`.
   */
  leaseTtl?: Duration;
  /**
   * Lease renewal interval for `ownership: 'lease'` (default `5s`). The holder
   * re-asserts the lease this often; keep it well below {@link EngineOptions.leaseTtl}
   * so a single slow renewal cannot let the lease lapse. Ignored when `ownership`
   * is not `'lease'`.
   */
  leaseRenewInterval?: Duration;
  /**
   * How long a booting `ownership: 'lease'` instance waits to acquire the lease
   * when another instance still holds it, before throwing
   * {@link EngineLeaseAcquisitionTimeoutError} (default `60s`). Size this above
   * both the outgoing instance's drain time and the lease TTL, so a graceful
   * handoff and a crash (no clean release, lease expires after TTL) both resolve.
   * Ignored when `ownership` is not `'lease'`.
   */
  leaseWaitTimeout?: Duration;
  /**
   * Claim time-to-live for `ownership: 'workflow-lease'` (default `30s`); like
   * {@link EngineOptions.leaseTtl} but scoped per workflow. Ignored otherwise.
   */
  workflowClaimTtl?: Duration;
  /**
   * Claim renewal interval for `ownership: 'workflow-lease'` (default `5s`);
   * like {@link EngineOptions.leaseRenewInterval}, scoped per workflow.
   */
  workflowClaimRenewInterval?: Duration;
  /**
   * History circuit-breaker thresholds. When `history.maxEvents` is set, a
   * workflow whose event-log record count would exceed it is forced to a
   * terminal `timed-out` state with reason {@link HISTORY_CIRCUIT_BREAKER_REASON}.
   * Omit to disable. There are no baked-in defaults.
   */
  history?: HistoryPolicy;
  /**
   * Operator-supplied sink for event-log ranges discarded by
   * `history.retentionWindow` compaction. Best-effort export only — see
   * {@link ArchiveAdapter}. Omit for no archival (the default).
   */
  archive?: ArchiveAdapter;
  /**
   * Payload-size cap thresholds. When `payloadSize.maxBytes` is set, a workflow
   * input, signal payload, or activity result whose serialized (codec-encoded)
   * size would exceed it is rejected at admission with `PayloadSizeExceededError`
   * before any storage write. Omit to disable. There are no baked-in defaults.
   */
  payloadSize?: PayloadSizePolicy;
  /** Payload compression applied at the storage layer. */
  compression?: CompressionOptions;
  checkpointHistory?: number;
  checkpointSizeWarningThreshold?: number;
  maxNestingDepth?: number;
  /**
   * Poll interval in milliseconds for the durable-timer scheduler, which scans
   * for expired deadlines, delayed starts, and scheduled occurrences once per
   * interval. Defaults to {@link DEFAULT_POLL_INTERVAL_MS} (1000ms). Must be a
   * positive safe integer when provided; it drives a live `setInterval`, so an
   * invalid value is rejected at construction rather than coerced. Primarily
   * useful for tests that need a fast (real-time, not deterministic) poll cycle —
   * for example to assert {@link EngineCreateOptions.startScheduler} arms the
   * poller without waiting a full real poll cycle.
   */
  schedulerPollIntervalMs?: number;
  /** Storage-size report interval in ms, at most 2147483647; defaults to 60s, `0` disables. */
  storageSizeReportIntervalMs?: number;
  /** Enable BroadcastChannel for cross-worker event coordination. Default: false. */
  broadcastEvents?: boolean;
  /**
   * Select where workflow generator turns execute. Omitting this defaults to
   * `'inline'`, which steps the generator in the engine isolate and is
   * appropriate only when workflow code is trusted. Use `'worker'` for
   * untrusted deployments: it requires `workerExecution` and applies hardened
   * Worker turn-timeout and protocol-message-size limits. Explicit `'inline'`
   * rejects `workerExecution`.
   */
  workflowExecutionMode?: 'inline' | 'worker' | 'realm';
  /**
   * Enable Worker-based workflow execution. When provided, workflow generator
   * turns run in Web Workers instead of inline on the engine isolate. Activities
   * are still executed on the main thread via the activity registry unless
   * `activityExecution` is also configured.
   *
   * Explicit `workflowExecutionMode: 'worker'` requires this object, applies
   * hardened defaults for Worker turn timeout and protocol-message size, and
   * rejects invalid runtime values. Explicit `workflowExecutionMode: 'inline'`
   * rejects this object to avoid ambiguous trust posture.
   *
   * Worker execution protects engine liveness and engine heap access. It is not
   * an operating-system sandbox: workflow code can still access APIs exposed in
   * the Worker runtime.
   */
  workerExecution?: {
    /** URL of the worker script, for example `new URL('./workflow-worker.ts', import.meta.url)`. */
    workerUrl: string | URL;
    /** Host-owned worker constructor, for example `bunWorkerFactory` or `nodeWorkerFactory`. */
    createWorker: import('../../workers/pool.ts').CreateWorker;
    /** Maximum number of concurrent workers. Default: 4. */
    poolSize?: number;
    /** Use Bun's `smol` worker option for smaller memory footprint. */
    smol?: boolean;
    /**
     * Host-enforced wall-clock timeout for each Worker `run` or `resume` turn.
     * Defaults to `1_000` in Worker mode. Provide a positive safe integer to
     * override the default.
     */
    workflowTurnTimeoutMs?: number;
    /**
     * Maximum encoded size of Weft-owned Worker protocol messages. Defaults to
     * `1_048_576` in explicit Worker mode. The minimum accepted value is
     * `4_096` so bounded failure envelopes can always cross the protocol.
     */
    maxProtocolMessageBytes?: number;
  };
  revisionRealmExecution?: import('./revision-realm-execution-options.ts').RevisionRealmExecutionOptions; // COR-249

  /**
   * Select how `ctx.run()` activity calls execute (COR-152). Omitting this
   * runs activities inline on the main thread via the activity registry — the
   * historical default. `{ mode: 'worker' }` dispatches to a local Web Worker
   * pool; `{ mode: 'remote' }` durably enqueues each call onto the engine's own
   * task ledger for a connected `RemoteWorker` to claim over the network. See
   * {@link ActivityExecutionOptions} for each mode's fields.
   *
   * The two modes are mutually exclusive by construction — this is a
   * discriminated union, not two independent flags — because they have
   * incompatible failure semantics: worker-mode failure surfaces as a local
   * process crash/timeout, remote-mode failure is a durable, possibly
   * long-outstanding task the engine never falls back from to local execution
   * (acceptance criterion 9).
   */
  activityExecution?: ActivityExecutionOptions;

  /** Built-in alerting configuration. */
  alerts?: AlertingOptions;

  /**
   * Unified interceptors registered at construction. This is equivalent to
   * calling `addInterceptor` for each entry; each interceptor participates in
   * the workflow and/or activity pipeline based on which hooks it implements.
   * The engine takes a defensive copy at construction — mutating this array
   * after passing it has no effect.
   */
  interceptors?: readonly Interceptor[];

  /**
   * Re-provide the non-serialized per-run `services` value (see
   * {@link StartOptions.services}) for a workflow recovered in a fresh process.
   * `engine.recoverAll()` and `engine.resume(id)` call this **before** the
   * generator is driven forward (and the delayed-start timer handler calls it
   * for a `startAfter`/`startAt` run that crashed before firing), so the resumed
   * body can read `ctx.services` exactly as it did before the crash.
   *
   * Return `{ status: 'available', services }` to supply the rebuilt
   * capabilities, or `{ status: 'unavailable', reason }` to fail just that one
   * recovered run — the engine and every other recovered run are unaffected.
   * Without a resolver, a recovered run that carries the durable "expects
   * services" marker fails before the generator advances and emits a diagnostic
   * warning naming this option.
   *
   * Contract a fresh integrator must know:
   * - Fires only for recovered inline runs that were launched WITH `services`
   *   (those carrying the durable "expects services" marker). A run started
   *   without `services` never reaches the resolver, regardless of what it would
   *   return — so a fail-closed resolver does not fail innocent no-services runs.
   * - `{ status: 'unavailable' }` permanently fails the run (terminal `failed`,
   *   `system` category) with `reason` as the message — not a "retry later"
   *   signal. A resolver *throw* is treated identically (error message → reason).
   * - May be called again on a later boot if a prior recovery left the run still
   *   recoverable (e.g. the terminal-fail commit faulted), so keep it idempotent.
   * - Inline only; worker-mode runs never invoke it.
   *
   * Engine-scoped: each engine instance carries its own resolver, so two engines
   * in one process never collide on per-run dependency reconstruction.
   */
  resolveWorkflowServices?: (
    info: WorkflowServicesResolverInfo,
  ) => WorkflowServicesResolution<TServices> | Promise<WorkflowServicesResolution<TServices>>;
  /**
   * Optional host sink for `ctx.log` records. When provided, every non-replayed
   * record from inline and worker workflow execution is routed here (pino, winston,
   * OpenTelemetry, a `createWorkflowLogStore` store's `sink`) **instead of** the
   * console; when omitted, records go to the matching process console.
   *
   * Engine-scoped: set once at construction. Records suppressed during replay never
   * reach it, so a recovered run does not re-emit its replayed prefix.
   */
  onLog?: (record: WorkflowLogRecord) => void;
  /** The `createWorkflowLogStore` store `Engine.getLogs` reads; the host wires its `sink` as `onLog`. */
  workflowLogs?: WorkflowLogStore;
}

/**
 * How `ctx.run()` activity calls execute (COR-152) — a discriminated union on
 * `mode`, set once at engine construction via {@link EngineOptions.activityExecution}.
 *
 * `'worker'` dispatches to a local Web Worker pool: activities must be
 * pre-registered in the worker via `createActivityWorkerEntryUrl`, and a call
 * blocks the caller's process the same as inline execution — it is a
 * different execution *thread*, not a different execution *process* or
 * *durability domain*.
 *
 * `'remote'` durably enqueues each call onto the engine's own task ledger
 * (`Engine.storage`) for a connected `RemoteWorker` to claim over the
 * network. This is a genuinely different durability domain: the call
 * survives an engine crash/restart, needs no server or worker connected at
 * enqueue time (acceptance criterion 7), and NEVER falls back to local
 * execution if no remote worker is available (acceptance criterion 9) — an
 * unavailable remote worker leaves the task durably queued, not silently
 * executed inline.
 *
 * The two modes are mutually exclusive by construction, not two independent
 * flags that could both be set — replacing the pre-COR-152
 * local-Worker-only `activityExecution` shape.
 *
 * Revoke a generated worker URL after the engine's worker pool is disposed.
 *
 * @example
 * ```ts
 * import { createActivityWorkerEntryUrl, revokeActivityWorkerEntryUrl, type ActivityExecutionOptions } from '@lostgradient/weft';
 *
 * const workerUrl = createActivityWorkerEntryUrl(new Map([['charge', (amount: unknown) => Number(amount)]]));
 * const worker: ActivityExecutionOptions = {
 *   mode: 'worker',
 *   workerUrl,
 *   poolSize: 4,
 *   smol: true,
 * };
 * const remote: ActivityExecutionOptions = {
 *   mode: 'remote',
 *   queue: 'payments',
 *   visibilityTimeoutMilliseconds: 30_000,
 *   retryPolicy: { maxAttempts: 3, initialBackoff: 1_000, backoffMultiplier: 2, maxBackoff: 30_000 },
 * };
 * void [worker, remote];
 * // After disposing the engine configured with `worker`:
 * revokeActivityWorkerEntryUrl(workerUrl);
 * ```
 */
export type ActivityExecutionOptions =
  | Readonly<{
      mode: 'worker';
      /** URL of the activity worker script (created via `createActivityWorkerEntryUrl`). */
      workerUrl: string | URL;
      /** Host-owned worker constructor, for example `bunWorkerFactory` or `nodeWorkerFactory`. */
      createWorker: import('../../workers/pool.ts').CreateWorker;
      /** Maximum number of concurrent activity workers. Default: 4. */
      poolSize?: number;
      /** Use Bun's `smol` worker option for smaller memory footprint. */
      smol?: boolean;
    }>
  | Readonly<{
      mode: 'remote';
      /** Task-ledger queue name for every task this engine enqueues. Defaults to `'default'`. */
      queue?: string;
      /**
       * Visibility timeout (ms) for a remote task when the per-call activity
       * `timeout` does not supply one. Defaults to `30_000`, matching the
       * server's own `dispatchTask` default.
       */
      visibilityTimeoutMilliseconds?: number;
      /** Default requeue/backoff policy recorded on every task this engine enqueues. */
      retryPolicy?: RetryPolicy;
      /** Test-only substitute for the default storage-backed {@link RemoteActivityBroker}. */
      broker?: RemoteActivityBroker;
    }>;
