/**
 * Server-host wrapper with WebSocket and SSE support, caller-supplied extra
 * routes, and clean shutdown.
 *
 * @module server
 */

import type {
  AuthConfig,
  CorsOptions,
  DiscoveryInfo,
  PackageAuthorizationScope,
  RateLimitConfig,
} from '../embedded/backchannel/src/index.ts';
import {
  type RegistrableOperation,
  overlapsReservedRoute,
} from '../embedded/backchannel/src/internals.ts';
import type { ServeOptions as HostServeOptions } from '../embedded/node-host/src/index.ts';
import { requireStorageCapability } from '../embedded/storage/src/index.ts';
import type { ConformanceTargetRunner } from '../conformance/targets.ts';
import type { Engine, RegistryAgnosticEngine } from '../core/engine.ts';
import type { RetryPolicy } from '../core/types.ts';
import type { PrometheusExporter } from '../observability/metrics.ts';
import { type RoutingPolicy, WorkerRegistry } from '../worker/registry.ts';
import type { ServerHandle, ServerHost } from './host.ts';
import type { WebSocketData } from './json-rpc-websocket-runtime.ts';
import type { WorkflowReadAuthorizer } from './operations/compare-workflow.ts';
import { createServerWebSocketHandlers } from './runtime/authentication-bridge.ts';
import {
  type EventBroadcastingHandle,
  wireEventBroadcasting,
} from './runtime/event-broadcasting.ts';
import { ServerDisposalStack } from './runtime/server-disposal-stack.ts';
import {
  shutdownAllWorkers as shutdownAllWorkersImpl,
  shutdownWorker as shutdownWorkerImpl,
} from './runtime/shutdown.ts';
import { stopServerForShutdown } from './runtime/stop-server.ts';
import { cancelTask, dispatchTaskImpl } from './runtime/task-dispatch.ts';
import {
  type TaskResultView,
  adoptTaskResultImpl,
  getTaskResultViewImpl,
} from './runtime/task-result-view.ts';
import { publishTokenMessage, publishWatchMessage } from './runtime/websocket-stream.ts';
import {
  buildFetchHandler,
  buildServerContext,
  buildServerHostConfig,
  cleanupWorkflowIndex,
  registerStackDisposers,
  resolveNetworkConfig,
} from './serve-internals.ts';
import type { SchedulingPolicy } from './task-queue-types.ts';
import { TaskQueue } from './task-queue.ts';
import type { WorkerAdmissionPolicy } from './worker-admission-policy.ts';

export type { WorkflowReadAuthorizer } from './operations/compare-workflow.ts';

/** Point-in-time counts of active server transport subscribers and workers. */
export type WeftServerConnections = {
  readonly fleetSse: number;
  readonly fleetWebSocket: number;
  readonly workflowSse: number;
  readonly workflowWebSocket: number;
  readonly workers: number;
};

export {
  wireEventBroadcasting,
  type EventBroadcastingHandle,
} from './runtime/event-broadcasting.ts';

export type {
  WorkerAdmissionDecision,
  WorkerAdmissionPolicy,
  WorkerAdmissionRequest,
} from './worker-admission-policy.ts';

// Re-export every option/handle *type* named in ServeOptions / WeftServer /
// TaskDispatch so a consumer of `@lostgradient/weft` can name them all
// from this entry point. (AuthConfig/RateLimitConfig ship from the auth block
// above; CorsOptions from its own export above.) The `Engine` instance you pass
// to `serve()` comes from the root `@lostgradient/weft` — its canonical home —
// not from here. WorkerRegistry stays a value to match the root export, and
// TaskQueue is a value so direct `handleRequest()` hosts can construct the live
// worker infrastructure exposed through HandlerOptions.
export type { ConformanceCheck, ConformanceReport } from '../conformance/run-conformance.ts';
export type {
  ConformanceTargetReport,
  ConformanceTargetRunner,
  ConformanceTargetSummary,
} from '../conformance/targets.ts';
export type { RetryPolicy } from '../core/types.ts';
export type { PrometheusExporter } from '../observability/metrics.ts';
export { WorkerRegistry, type RoutingPolicy } from '../worker/registry.ts';
export type { TaskResultView } from './runtime/task-result-view.ts';
export type { SchedulingPolicy } from './task-queue-types.ts';
export { TaskQueue } from './task-queue.ts';

/**
 * Bun route table accepted by `serve({ host: bunServerHost, routes })`.
 *
 * It is Bun's own `routes` type, parameterized by the data Weft attaches to its
 * WebSocket connections, so a route handler receives the same `server` that
 * Weft's own handlers do.
 *
 * @example
 * ```ts
 * import type { ServeRoutes } from '@lostgradient/weft';
 *
 * const routes: ServeRoutes = {
 *   '/status': new Response('ok'),
 *   '/reports/:id': (request) => Response.json({ id: request.params['id'] }),
 * };
 * void routes;
 * ```
 */
export type ServeRoutes = NonNullable<HostServeOptions<WebSocketData>['routes']>;

/** The runtime-specific function that binds Weft's HTTP and WebSocket server. */
export type { ServerHost } from './host.ts';

/**
 * Startup policy for `serve()` when no `auth` configuration is supplied.
 *
 * @example
 * ```ts
 * import type { UnauthenticatedAccessPolicy } from '@lostgradient/weft';
 *
 * const unauthenticatedAccess: UnauthenticatedAccessPolicy = 'reject';
 * void unauthenticatedAccess;
 * ```
 */
export type UnauthenticatedAccessPolicy = 'warn' | 'allow' | 'reject';

/**
 * Configuration object for the `serve()` function.
 *
 * At minimum supply an `engine` and optionally a `port`.  Authentication,
 * routing policy, metrics, and worker-dispatch settings are all optional — the
 * server runs with sensible defaults when omitted.
 *
 * @example
 * ```ts
 * import { serve, type ServeOptions } from '@lostgradient/weft';
 * import { Engine } from '@lostgradient/weft';
 * import { MemoryStorage } from '@lostgradient/storage';
 *
 * await using storage = new MemoryStorage();
 * await using engine = new Engine({ storage });
 *
 * const options: ServeOptions = {
 *   engine,
 *   port: 3000,
 *   auth: { apiKeys: ['secret'], defaultApiKeyScopes: ['workflows:read'] },
 * };
 * await using server = serve(options);
 * console.log(server.url); // http://localhost:3000
 * ```
 */
export interface ServeOptions {
  /** Required runtime host. Import `bunServerHost` or `nodeServerHost` from its subpath. */
  host: ServerHost<WebSocketData>;
  /**
   * The engine `serve()` hosts. Typed as {@link RegistryAgnosticEngine}
   * (see its JSDoc) rather than the plain default `Engine`, so both
   * documented construction patterns type-check: `new Engine({ storage })`
   * (registry inferred as the default, empty registry) and
   * `Engine.create({ workflows })` (registry narrowed to the concrete
   * workflow map). `serve()` never calls registry-typed methods
   * (`register`, `start`, etc.) on this value — only registry-erased ones
   * (`storage`, event listening, `dispatchEvent`). See #708.
   */
  engine: RegistryAgnosticEngine;
  /**
   * Operations declared outside this package, served alongside Weft's own.
   *
   * This is what makes the catalog shared rather than Weft-private.
   * `@lostgradient/operative` and `@lostgradient/bureau` declare subscriptions with
   * `defineOperation`, and a gateway serving all three passes them here to
   * get one dispatch pipeline, one access policy, one transport matrix, and
   * one set of discovery documents instead of a second RPC surface beside
   * this one.
   *
   * A duplicate name fails registry construction — synchronously, before a
   * port is bound — so a foreign operation cannot shadow one of Weft's.
   *
   * `serve()` hands each operation its `Engine` as `host`, so an operation
   * that needs more than an engine provides (a `bureauFeeds` registry, say)
   * is a type error here rather than a runtime failure. Serve those through
   * `createOperationHandler`, which delivers the host they declare.
   */
  operations?: ReadonlyArray<RegistrableOperation<RegistryAgnosticEngine>>;
  /**
   * Package scopes this server recognizes beyond Weft's built-in vocabulary,
   * such as `bureau.tasks:read`, for the packages whose `operations` require
   * them. The server's authenticator retains them from JWT `scope`, `scp`,
   * and `permissions` claims, from `defaultApiKeyScopes`, and from the
   * principal `resolveApiKeyPrincipal` returns; any other unknown scope is
   * still dropped. They belong to this server alone: another
   * `serve()` in the same process does not see them.
   *
   * Each entry must be `<namespace>.<resource>:<action>`, and the `weft`
   * namespace is reserved. An invalid entry throws synchronously, before a
   * port is bound.
   */
  additionalScopes?: readonly PackageAuthorizationScope[];
  /**
   * Signing authority for server-issued destructive worker start override
   * previews. Configure this when exposing `weft.worker.startoverrides.preview`
   * and when operation-backed starts should consume those previews atomically
   * with terminal-run replacement.
   */
  workerStartOverrideSigningSecret?: string;
  /**
   * The worker commands `weft.conformance.report` may run the RemoteWorker
   * protocol conformance checks against, built by `createConformanceTargets`
   * from `@lostgradient/weft/testing`. A request can only name one of these
   * targets; it can never supply a command, so this runner holds the complete
   * set of processes the operation can start. Each run happens in a private
   * sandbox server, never against this server's own fleet. Omit to register
   * no targets: `weft.conformance.targets` then lists none and
   * `weft.conformance.report` answers `NotFound`.
   *
   * The factory lives in the testing subpath, not here, because running a
   * target spawns processes: the root entry stays free of `Bun.spawn` so it
   * still bundles for the browser (COR-1192). `createConformanceTargets`
   * validates synchronously, so an invalid name, empty command, or
   * non-positive timeout throws before `serve()` is even called.
   *
   * @example
   * ```ts
   * import { Engine, serve } from '@lostgradient/weft';
   * import { MemoryStorage } from '@lostgradient/storage';
   * import { createConformanceTargets } from '@lostgradient/weft/testing';
   *
   * const engine = new Engine({ storage: new MemoryStorage() });
   * await using server = serve({ host: bunServerHost,
   *   engine,
   *   port: 0,
   *   conformanceTargets: createConformanceTargets({
   *     reference: { command: ['bun', './worker.ts'], timeoutMs: 15_000 },
   *   }),
   * });
   * console.log(server.url);
   * ```
   */
  conformanceTargets?: ConformanceTargetRunner;
  /**
   * The clock, in milliseconds since the epoch, that stamps each event frame the server
   * broadcasts and each fleet-feed event's `emittedAtMs`. Defaults to `Date.now`. A host that runs
   * its engine on its own clock passes that clock, so the frames read the engine's time.
   */
  clock?: () => number;
  port?: number;
  hostname?: string;
  /** Enable Bun's development mode (HMR, source maps, detailed errors). */
  development?: boolean;
  /**
   * Extra Bun routes served on the same origin as Weft's API, passed through
   * to the selected host's `routes` option. Hosts match these before the
   * handler that serves Weft's API and discovery endpoints, so a key may not
   * claim any of them: `serve()` throws before binding the port when a key
   * equals or falls under `/api` or `/v1`, equals `/mcp`, `/jsonrpc`, or a
   * direct route such as `/openapi.json`, or is a pattern (containing `*` or
   * `:`) that could match one of those paths. Paths no route matches still
   * fall through to Weft.
   */
  routes?: ServeRoutes;
  /**
   * Authentication configuration. When provided, all non-public endpoints require valid credentials.
   *
   * Every catalog operation except `weft.system.principal` requires a scope, so
   * static `apiKeys` need `defaultApiKeyScopes` (the scopes each key holds), or
   * a `resolveApiKeyPrincipal` resolver: `serve()` throws before binding when
   * `apiKeys` is non-empty and neither is configured.
   */
  auth?: AuthConfig;
  /**
   * In-process request rate limiting. When provided, the server throttles
   * requests per key — the authenticated principal's subject when available,
   * otherwise the client address — returning HTTP `429` with `Retry-After`
   * once a key exceeds its window budget. Public-path requests (health,
   * metrics, discovery) and CORS preflight are exempt.
   *
   * **This is a single-process load-shedding guardrail, not a distributed
   * quota.** Behind multiple instances each process keeps its own counters;
   * deployments needing a global budget should still front Weft with a
   * shared reverse-proxy limiter. Omitting `rateLimit` disables limiting (the
   * historical behavior). See {@link RateLimitConfig}.
   */
  rateLimit?: RateLimitConfig;
  /**
   * Cross-Origin Resource Sharing policy for browser clients (external
   * dashboards and the Service Worker / IndexedDB browser runtime) that call
   * the server from a different origin. **Omitting `cors` is the safe default:
   * the server emits no `Access-Control-*` headers and only same-origin browser requests
   * succeed — it never defaults to `Access-Control-Allow-Origin: *`.** When set,
   * `serve()` answers CORS preflight (`OPTIONS`) requests and decorates
   * responses for allowed origins, and rejects cross-origin WebSocket upgrades
   * from disallowed origins. Validated synchronously: a wildcard origin with
   * `credentials: true`, or with an `Authorization` allowed-header, throws
   * before the port binds. See {@link CorsOptions}.
   */
  cors?: CorsOptions;
  /**
   * Startup policy when `auth` is omitted. Defaults to `'warn'`, which starts
   * the server and logs a loud warning. Set `'reject'` for production
   * deployments so an omitted auth configuration fails closed before binding.
   * Set `'allow'` only for explicitly trusted local process boundaries.
   *
   * With `'warn'` or `'allow'`, the server identifies nobody: every request
   * runs as the `unauthenticated-local` principal, which holds every built-in
   * scope, so every built-in operation is reachable by any caller that can reach
   * the port. An operation registered through `operations` that needs a package
   * scope (`additionalScopes`) is not: the local principal holds no package scope,
   * so it needs a credential that does.
   */
  unauthenticatedAccess?: UnauthenticatedAccessPolicy;
  /**
   * Maximum request body size in bytes for REST operation routes and JSON-RPC
   * HTTP. Defaults to 1 MB. Oversized requests are rejected before the full body
   * is buffered.
   */
  maxRequestBodyBytes?: number;
  /**
   * Maximum concurrent `/v1/workflows/:id/stream`,
   * `/v1/workflows/:id/watch`, and `/v1/workflows/:id/events/sse`
   * connections for a single workflow. Defaults to 100. Excess WebSockets are
   * closed with policy-violation code `1008` after the upgrade opens; excess
   * workflow SSE requests return `429`.
   */
  maxStreamConnectionsPerWorkflow?: number;
  /** How often (in ms) the server scans the task ledger for expired visibility deadlines. Defaults to 5 000. */
  visibilityPollIntervalMs?: number;
  /**
   * Grace period (in ms) between a worker WebSocket close and the requeue of
   * its in-flight tasks. A re-`register` from the same `workerId` within this
   * window cancels the pending requeue so the reconnect keeps the work it
   * already started. Defaults to `2_000`. Set to `0` to disable the grace
   * period entirely — close handler runs requeue inline as in earlier versions
   * of the server. Use `100` only for low-latency test or embedded scenarios;
   * use `5_000` for cloud or load-balancer deployments where replacement
   * workers commonly need several seconds to reconnect. Values are clamped to
   * `[0, 5_000]`.
   */
  workerReconnectGracePeriodMs?: number;
  /**
   * How long (in ms) a leased-origin `cancelTask` waits for the worker's
   * cooperative `taskResult(status: 'cancelled')` before the periodic
   * reconciliation scan force-settles the attempt as cancelled with
   * `uncertain: true` (COR-230, acceptance criterion 15). Defaults to
   * `30_000`. Values are clamped to `[0, 300_000]`.
   */
  cancellationGracePeriodMs?: number;
  /**
   * How long (in ms) an adopted terminal task-ledger record is retained
   * before the periodic reconciliation scan reaps it. Defaults to `undefined`
   * — retention is opt-in, and unset means terminal records are kept forever
   * regardless of adoption, matching the durable ledger's default posture of
   * never discarding a task's authoritative record without an explicit
   * policy. Only adopted records are ever eligible; a terminal record whose
   * result no caller has adopted via {@link WeftServer.adoptTaskResult} is
   * retained indefinitely no matter how old it is. Unlike workflow history's
   * count-based `history.retentionWindow`, this is time-based — a terminal
   * task record has no natural sequence axis to bound by count.
   */
  taskRetentionWindowMs?: number;
  /**
   * Maximum time (in ms) `server.stop()` waits for connected remote workers to
   * drain in-flight task results after receiving a shutdown frame before the
   * Bun server is stopped. Defaults to `30_000`.
   */
  workerShutdownTimeoutMs?: number;
  /**
   * Routing policy used by the {@link WorkerRegistry} when dispatching tasks.
   * Defaults to `'least-loaded'`. Set to `'round-robin'` for deterministic
   * rotation across workers.
   *
   * **Note on `'fair-share'`:** fair-share requires a `fairShareKey` to be
   * passed at dispatch time via {@link TaskDispatch.fairShareKey}. `serve()`
   * does not derive that key automatically — call
   * sites must thread it through each `dispatchTask()` call themselves. When
   * the key is omitted on a dispatch, the registry degrades gracefully to
   * least-loaded for that single call.
   */
  routingPolicy?: RoutingPolicy;
  /**
   * Gate on which workers may become routing-eligible, evaluated after the
   * manifest is validated and checked for deployment consistency and before
   * registry insertion. Defaults to `undefined`, which accepts every worker
   * that already passed authentication — the behavior before this option
   * existed.
   */
  workerAdmissionPolicy?: WorkerAdmissionPolicy;
  /**
   * Per-run read gate, evaluated after the `workflows:read` scope check, for
   * the operations that read a run other than the one the caller named.
   * `weft.workflows.compare` calls it for the fork and for its source, and
   * answers `NotFound` (the fault a missing fork gets, naming only the fork)
   * when either is denied, so a caller cleared for a fork cannot read its
   * source through it. Return `false` to deny; a throw is an internal error,
   * never a denial. Defaults to `undefined`, which leaves the scope alone to
   * decide.
   */
  authorizeWorkflowRead?: WorkflowReadAuthorizer;
  /**
   * Scheduling policy used by the {@link TaskQueue} when ordering pending tasks
   * within a queue. Defaults to `'priority'`.
   */
  schedulingPolicy?: SchedulingPolicy;
  /**
   * Optional {@link PrometheusExporter} that produces the body of `/v1/metrics`.
   * Recommended for projects that source metrics from the OpenTelemetry SDK —
   * e.g. wrap `@opentelemetry/exporter-prometheus` to satisfy the interface.
   */
  prometheusExporter?: PrometheusExporter;
  /**
   * Optional metadata applied uniformly to all three discovery documents
   * (`/openapi.json`, `/openrpc.json`, `/asyncapi.json`). When set, the
   * description, contact, license, and externalDocs fields appear in every
   * discovery surface from one source — ensuring zero drift across the
   * three documents.
   */
  discoveryInfo?: DiscoveryInfo;
  /**
   * Explicit public origin used by discovery routes that emit absolute URLs,
   * including `/.well-known/api-catalog` and `/.well-known/mcp.json` (e.g.
   * `https://api.example.com`). Recommended in production. Either this or
   * `trustedHosts` MUST be set or those discovery routes return 503.
   */
  publicOrigin?: string;
  /**
   * Allowlist of `Host` values trusted to source absolute URLs in
   * discovery routes that emit absolute URLs, including
   * `/.well-known/api-catalog` and `/.well-known/mcp.json`. Required (with
   * `publicOrigin` as the alternative) in production — the selected host resolves
   * `request.url` from the incoming Host header so attackers can otherwise
   * poison the discovery URLs.
   */
  trustedHosts?: ReadonlyArray<string>;
}

/**
 * Descriptor for a task dispatched to a remote worker via
 * {@link WeftServer.dispatchTask}.
 *
 * `operationId`, `activityName`, and `workflowType` are required; all other
 * fields refine routing, retry behaviour, and priority.  Set `sticky: true`
 * together with `workflowId` to route the task to the worker that last
 * handled tasks for that workflow.
 *
 * @example
 * ```ts
 * import { type TaskDispatch } from '@lostgradient/weft';
 *
 * const task: TaskDispatch = {
 *   operationId: crypto.randomUUID(),
 *   activityName: 'sendEmail',
 *   workflowType: 'notifications',
 *   input: { to: 'user@example.com', subject: 'Hello' },
 *   queue: 'email',
 *   retryPolicy: { maxAttempts: 3, initialBackoff: '1s', backoffMultiplier: 2, maxBackoff: '30s' },
 * };
 * void task;
 * ```
 */
export interface TaskDispatch {
  operationId: string;
  activityName: string;
  input: unknown;
  /** Queue to dispatch the task to. Defaults to `'default'`. */
  queue?: string;
  /**
   * The dispatching workflow's registered type. Required — the durable task
   * ledger's envelope (`RemoteTaskBase.workflowType`) is required, and
   * `buildWorkerExecutionIdentity` needs it to look up the claiming worker's
   * manifest entry (`manifest.workflows[workflowType].activities[activityName]`).
   * `dispatchTaskImpl` rejects a call missing this field with an actionable
   * error rather than defaulting it — there is no safe placeholder value.
   */
  workflowType: string;
  /** Workflow ID. Required for sticky routing to track worker affinity. */
  workflowId?: string | undefined;
  /** Durable token for the workflow run that launched this task, when known. */
  workflowExecutionToken?: string | undefined;
  /**
   * The dispatching workflow run's persisted `WorkflowState.revision`
   * (WFT-20), when known. When BOTH `workflowId` and `workflowRevision` are
   * supplied, `dispatchTask` rejects the dispatch before reserving any
   * worker capacity if the persisted run's revision disagrees — the run was
   * displaced (e.g. by a `start-new` restart) since this revision was
   * captured. The worker echoes this value back on `taskResult`; a
   * completion whose echoed revision disagrees with the in-flight dispatch's
   * is rejected as stale.
   */
  workflowRevision?: string | undefined;
  /** When true, prefer the worker that last handled a task for this workflow. Requires `workflowId`. */
  sticky?: boolean;
  /** Visibility timeout in milliseconds. Defaults to `DEFAULT_VISIBILITY_TIMEOUT` (30 000). */
  visibilityTimeout?: number;
  /** Retry policy governing maxAttempts and backoff between reassignment attempts. */
  retryPolicy?: RetryPolicy;
  /** Propagated interceptor headers (e.g. W3C trace context, auth tokens). */
  headers?: Record<string, string>;
  /** Task priority. Higher values are dequeued first. Agent tasks default to 10. */
  priority?: number;
  /**
   * Partition key for `'fair-share'` routing — typically a customer
   * id. Ignored by other policies. When omitted under `'fair-share'`, the
   * registry degrades gracefully to `'least-loaded'` for that dispatch.
   */
  fairShareKey?: string;
}

/**
 * Handle returned by `serve()` that exposes the running server's address,
 * worker registry, task dispatch, and shutdown controls.
 *
 * Implements `AsyncDisposable` — `serve()` itself is synchronous, but the
 * returned handle is awaitable for cleanup. Use `await using server = serve(...)`
 * in TypeScript 5.2+ to have the server stop automatically when the enclosing
 * block exits.
 *
 * Both `registry` ({@link WorkerRegistry}) and `taskQueue` ({@link TaskQueue})
 * are re-exported from `'@lostgradient/weft'`, so you can name these
 * types without a second import. Still prefer `WeftServer` methods
 * (`dispatchTask`, `shutdownWorker`, etc.) over reaching into `taskQueue`
 * directly — it is exposed for inspection, not as a stable mutation surface.
 *
 * @example
 * ```ts
 * import { serve, type WeftServer } from '@lostgradient/weft';
 * import { Engine } from '@lostgradient/weft';
 * import { MemoryStorage } from '@lostgradient/storage';
 *
 * await using storage = new MemoryStorage();
 * await using engine = new Engine({ storage });
 * await using server: WeftServer = serve({ host: bunServerHost, engine, port: 4000 });
 *
 * console.log(server.url);            // http://localhost:4000
 * console.log(server.registry);       // WorkerRegistry instance
 * await server.stop();
 * ```
 */
export interface WeftServer extends AsyncDisposable {
  readonly port: number;
  readonly hostname: string;
  readonly url: string;
  readonly registry: WorkerRegistry;
  readonly taskQueue: TaskQueue;
  /** All registered operation names for in-process composition, including hidden operations. */
  readonly operationNames: readonly string[];
  /**
   * Resolves once startup task-ledger recovery (WFT-23) has reconstructed
   * every non-terminal task's in-memory indexes from durable storage;
   * rejects if the recovery scan itself failed. `dispatchTask`, long-poll
   * claim/result handling, and worker registration all await this
   * internally before touching the ledger, so awaiting it explicitly is
   * optional — it exists for callers (health checks, orchestration) that
   * want to observe readiness without dispatching a probe task.
   */
  readonly ready: Promise<void>;
  /** Return a point-in-time snapshot of active transport subscribers/connections. */
  connections(): WeftServerConnections;
  /**
   * Drain connected remote workers, then stop the underlying Bun server.
   *
   * During the drain, each connected worker receives a shutdown frame and may
   * still deliver in-flight `taskResult` messages. The drain waits up to
   * {@link ServeOptions.workerShutdownTimeoutMs}, defaulting to 30 seconds,
   * before teardown continues.
   */
  stop(): Promise<void>;
  /** Dispatch a task to the best available worker. Returns true if dispatched. */
  dispatchTask(task: TaskDispatch): Promise<boolean>;
  /**
   * Read the current public view of a dispatched task's ledger record.
   * Returns `null` if no record exists — never dispatched, or a retained
   * terminal record was already reaped. See {@link TaskResultView}.
   */
  getTaskResult(operationId: string): Promise<TaskResultView | null>;
  /**
   * Mark a terminal task's result as adopted — the durable assertion that
   * whatever consumed the result (a workflow's own checkpoint, or other
   * application logic) has durably incorporated it. Resolved records require
   * the `resultDigest` returned by {@link getTaskResult}; cancelled and
   * retry-exhausted records omit their private synthetic digest and expose a
   * token-safe `adoptionToken` instead. Returns `true` once adopted; `false` if
   * the record is not currently terminal or the required digest does not
   * match. Only adopted terminal records become eligible for
   * {@link ServeOptions.taskRetentionWindowMs} reaping.
   */
  adoptTaskResult(operationId: string, adoptionKey: string): Promise<boolean>;
  /** Send a shutdown message to a specific worker and wait for it to disconnect. Returns true if the worker was found. */
  shutdownWorker(workerId: string, options?: { timeoutMs?: number }): Promise<boolean>;
  /** Send a shutdown message to all connected workers and wait for them to disconnect. */
  shutdownAllWorkers(options?: { timeoutMs?: number }): Promise<void>;
  /**
   * Request cancellation of `operationId` (COR-230). Durably records
   * cancellation intent through the task ledger before any control is sent
   * to a worker — a queued task commits straight to a cancelled terminal
   * record with no worker delivery; a leased task commits `Leased -->
   * Cancelling` first, then best-effort sends the `cancel` control. Returns
   * `true` once intent is durably recorded (or already was), regardless of
   * whether delivery to a live worker succeeded; `false` when there is no
   * live attempt left to cancel (already resolved some other way, or a
   * result is already mid-commit).
   */
  cancelTask(operationId: string, cancellationReason?: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/** The runner a server without `conformanceTargets` uses: it lists none and runs none. */
const NO_CONFORMANCE_TARGETS: ConformanceTargetRunner = {
  list: () => [],
  run: () => undefined,
};

/**
 * Copy the caller's extra routes after rejecting any key that would shadow one
 * of Weft's own endpoints. Bun matches `routes` before the `fetch` fallback
 * where the entire API is dispatched, and `fetch` never runs for a path a route
 * already matched, so an overlapping key would answer in place of the API.
 */
function resolveServeRoutes(routes: ServeRoutes | undefined): ServeRoutes {
  const resolvedRoutes: ServeRoutes = { ...routes };
  for (const routeKey of Object.keys(resolvedRoutes)) {
    if (overlapsReservedRoute(routeKey)) {
      throw new Error(
        `serve() routes must not claim Weft's own paths, but "${routeKey}" overlaps /api, /v1, /mcp, /jsonrpc, or a direct route such as /openapi.json`,
      );
    }
  }
  return resolvedRoutes;
}

/**
 * Start the Weft HTTP + WebSocket + SSE server.
 *
 * `serve()` validates the supplied `auth` configuration synchronously and
 * throws `Error` before binding the port if any auth setting is invalid.
 * Every non-terminal task record from previous server runs is recovered from
 * durable storage on startup so no task is silently lost across restarts —
 * see `WeftServer.ready`. Task dispatch, claim, completion, and worker
 * registration all wait for that recovery to finish (or fail loudly if it
 * doesn't) before touching the ledger.
 *
 * The returned `WeftServer.taskQueue` is exposed for inspection, not as a stable
 * mutation surface — prefer `WeftServer` methods (`dispatchTask`,
 * `shutdownWorker`, etc.) over reaching into it directly.
 *
 * @example
 * ```ts
 * import { Engine, workflow } from '@lostgradient/weft';
 * import { MemoryStorage } from '@lostgradient/storage';
 * import { serve } from '@lostgradient/weft';
 *
 * await using engine = new Engine({ storage: new MemoryStorage() });
 * engine.register(
 *   workflow({ name: 'greet' }).execute(async function* (
 *     _ctx: import('@lostgradient/weft').WorkflowContext,
 *     input: { name: string },
 *   ) {
 *     return `Hello, ${input.name}!`;
 *   }),
 * );
 *
 * await using server = serve({ host: bunServerHost, engine, port: 7233 });
 * console.log(`Weft listening on ${server.url}`);
 * ```
 */
export function serve(options: ServeOptions): WeftServer {
  // Every serve() call constructs a WorkerRegistry/TaskQueue that dispatches
  // through the durable remote task ledger (WFT-22) — claim, heartbeat,
  // completion, and requeue all commit through `storage.conditionalBatch`.
  // Fail fast, synchronously, before binding a port, rather than at the
  // first dispatch: "Remote activity execution fails construction or server
  // attachment with an actionable capability error" (project brief).
  requireStorageCapability(
    options.engine.storage,
    'conditionalBatch',
    'Remote task ledger (durable dispatch, claim, heartbeat, completion, and requeue)',
  );
  const routes = resolveServeRoutes(options.routes);
  const { port, hostname, development, tlsOptions, serverOptions, serverMetricsCollector } =
    resolveNetworkConfig(options);

  const conformanceTargetRunner = options.conformanceTargets ?? NO_CONFORMANCE_TARGETS;
  const context = buildServerContext(
    { ...serverOptions, conformanceTargetRunner },
    serverMetricsCollector,
  );
  const boundCleanup = (operationId: string): void => cleanupWorkflowIndex(context, operationId);

  const serverHolder: { current: ServerHandle<WebSocketData> | null } = { current: null };
  const server = options.host(
    buildServerHostConfig(
      port,
      hostname,
      development,
      routes,
      tlsOptions,
      buildFetchHandler(serverHolder, context, serverOptions),
      createServerWebSocketHandlers(context, serverOptions, boundCleanup),
    ),
  );
  serverHolder.current = server;

  const stack = new ServerDisposalStack();
  // Register the server-stop disposer before wiring anything else, so a failure
  // during broadcasting setup still releases the bound port instead of leaking it.
  stack.defer(() => stopServerForShutdown(server));

  let broadcastingHandle: EventBroadcastingHandle;
  try {
    // Registry-erase the widened `ServeOptions.engine` back to the plain
    // default `Engine` `wireEventBroadcasting` expects — see the field's
    // JSDoc / #708. Every caller in this module only exercises
    // registry-erased `Engine` behavior.
    broadcastingHandle = wireEventBroadcasting(options.engine as Engine, server, {
      publishTokenMessage: (workflowId, sequence, message) => {
        publishTokenMessage(context, workflowId, sequence, message);
      },
      publishWatchMessage: (workflowId, sequence, message) => {
        publishWatchMessage(context, workflowId, sequence, message);
        // The event is stored by now, so a feed subscriber may replay it.
        context.watchEventFeed.notify(workflowId, sequence, message);
      },
      fleetEventFeed: context.fleetEventFeed,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
    });
  } catch (error) {
    // Stop the server before propagating. The stack's async disposers have not
    // been registered yet and the only resource that needs releasing is the
    // bound server. `serve()` is synchronous, so we kick the stop and rely on
    // Bun's force-stop to release the port promptly; the returned promise is
    // best-effort and the error propagation is what the caller observes.
    void stopServerForShutdown(server);
    throw error;
  }

  registerStackDisposers(stack, context, options, broadcastingHandle, boundCleanup);
  // Startup task-ledger recovery (WFT-23) was already started inside
  // `buildServerContext`, as early as possible relative to context
  // construction — see that function's doc comment.
  // Process-level signal handling is the CLI's responsibility (`cli-main.ts`);
  // installing it here would race with the CLI and leak handlers across
  // repeated `serve()` calls in library/test contexts.

  const scheme = tlsOptions ? 'https' : 'http';
  const ready = Promise.all([
    context.taskLedgerRecovery.ready,
    server.ready ?? Promise.resolve(),
  ]).then(() => undefined);
  // `ready` is optional for callers, but must not turn a startup recovery
  // failure into a process-level unhandled rejection. Awaiters still receive
  // the original failure from this promise.
  ready.catch(() => undefined);

  const weftServer: WeftServer = {
    get port() {
      return server.port ?? port;
    },
    get hostname() {
      return server.hostname ?? hostname;
    },
    get url() {
      return `${scheme}://${server.hostname ?? hostname}:${server.port ?? port}`;
    },
    registry: context.registry,
    taskQueue: context.taskQueue,
    operationNames: Object.freeze(context.liveOperationRegistry.list().map(({ name }) => name)),
    ready,
    connections: () => ({ ...context.connectionCounts }),
    async stop() {
      await stack.dispose();
    },
    dispatchTask: (task) => dispatchTaskImpl(context, options, task),
    getTaskResult: (operationId) => getTaskResultViewImpl(options.engine.storage, operationId),
    adoptTaskResult: (operationId, resultDigest) =>
      adoptTaskResultImpl(options.engine.storage, operationId, resultDigest),
    shutdownWorker: (workerId, shutdownOptions) =>
      shutdownWorkerImpl(context, workerId, shutdownOptions),
    shutdownAllWorkers: (shutdownOptions) => shutdownAllWorkersImpl(context, shutdownOptions),
    cancelTask: (operationId, cancellationReason) =>
      cancelTask(context, options, operationId, cancellationReason),
    [Symbol.asyncDispose]() {
      return stack.dispose();
    },
  };
  return weftServer;
}
