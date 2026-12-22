import type { Socket } from '../../embedded/node-host/src/index.ts';
import { WEFT_SCOPE_VOCABULARY } from '../../authorization-scopes.ts';
import type { ServerHandle, ServerHost } from '../host.ts';

import { type AuthConfig, authContextToPrincipal } from '../../embedded/backchannel/src/index.ts';
import {
  type AuthContext,
  type OpenApiSecuritySchemeName,
  API_PREFIX,
  JSON_RPC_PATH,
  MCP_STREAMABLE_HTTP_PATH,
  buildPreflightResponse,
  closeJsonRpcWebSocketSession,
  decorateResponseWithCors,
  handleJsonRpcWebSocketMessage,
  isPreflightRequest,
} from '../../embedded/backchannel/src/internals.ts';
import type { Engine, RegistryAgnosticEngine } from '../../core/engine.ts';
import { handleMcpHttpRequest } from '../../mcp/http.ts';
import type { PrometheusExporter } from '../../observability/metrics.ts';
import { type HandlerOptions, handleRequest } from '../handler.ts';
import { handleJsonRpcHttpRequestSafely } from '../json-rpc-transport-helpers.ts';
import { type WebSocketData, openJsonRpcWebSocketSession } from '../json-rpc-websocket-runtime.ts';
import {
  type ServerContext,
  acquireFleetSseConnection,
  acquireFleetWebSocketConnection,
  acquireWorkflowSseConnection,
  acquireWorkflowWebSocketConnection,
} from './context.ts';
import { gateRequest } from './request-gate.ts';
import { handleTaskHeartbeatRequest, handleTaskPollRequest } from './task-polling.ts';
import { handleTaskResultRequest } from './task-result-submission.ts';
import {
  acquireWorkflowStreamConnection,
  addStreamSocket,
  addWatchSocket,
  removeStreamSocket,
  removeWatchSocket,
  removeWorkflowStreamConnection,
  replayTokenStream,
  replayWatchEvents,
} from './websocket-stream.ts';
import { handleWebSocketUpgrade } from './websocket-upgrade.ts';
import { handleWorkerWebSocketMessage } from './websocket-worker.ts';
import { runWorkerDisconnectRequeue } from './worker-disconnect-requeue.ts';
import { handleWorkerSessionRequest } from './worker-sessions.ts';

type ServerFetchOptions = {
  host: ServerHost<WebSocketData>;
  // Widened to `RegistryAgnosticEngine` (see its JSDoc / #708) to match the
  // public `ServeOptions.engine` / `ResolvedServeOptions.engine` this type is
  // always constructed from; every usage in this file only exercises
  // registry-erased `Engine` behavior.
  engine: RegistryAgnosticEngine;
  prometheusExporter?: PrometheusExporter;
  discoveryInfo?: import('../../embedded/backchannel/src/index.ts').DiscoveryInfo;
  publicOrigin?: string;
  trustedHosts?: ReadonlyArray<string>;
  maxRequestBodyBytes?: number;
};

export function deriveSupportedOpenApiSecuritySchemes(
  auth: AuthConfig | undefined,
): ReadonlySet<OpenApiSecuritySchemeName> {
  const schemes = new Set<OpenApiSecuritySchemeName>();
  if (auth?.jwt !== undefined) {
    schemes.add('bearerAuth');
  }
  if ((auth?.apiKeys?.length ?? 0) > 0 || auth?.resolveApiKeyPrincipal !== undefined) {
    schemes.add('apiKeyAuth');
  }
  return schemes;
}

/**
 * Strip the external {@link API_PREFIX} from a request so all downstream
 * matching — WebSocket-upgrade regexes, the `/mcp` and `/jsonrpc` literals,
 * REST bindings, direct routes, and the authentication allowlist — operates on
 * canonical root-relative paths (`/api/v1/workflows` → `/v1/workflows`).
 *
 * Only `${API_PREFIX}/<non-empty>` is stripped. Bare `/api` and `/api/` are
 * left untouched so they fall through to the canonical 404 rather than aliasing
 * the root. Paths that don't start with the prefix — including the root-stable
 * carve-outs (`/v1/health`, `/openrpc.json`, `/.well-known/*`, …) — are
 * returned unchanged.
 *
 * The rewritten request is constructed via `new Request(url, request)` so the
 * method, headers, body, signal, and duplex flag are copied intact; only the
 * URL changes.
 */
function stripApiPrefix(request: Request): Request {
  const url = new URL(request.url);
  const prefixedRoot = `${API_PREFIX}/`;
  // Require a non-empty, non-slash segment after `${API_PREFIX}/`. The char at
  // `pathname[prefixedRoot.length]` is the first character after `/api/`:
  //   - `/api`        → does not start with `/api/`, returned unchanged
  //   - `/api/`       → char is `undefined` → returned unchanged (canonical 404)
  //   - `/api//v1/x`  → char is `/` → returned unchanged (avoids a `//v1/x`
  //                     pathname that would route surprisingly)
  //   - `/api/v1/x`   → char is `v` → stripped to `/v1/x`
  const nextChar = url.pathname[prefixedRoot.length];
  if (!url.pathname.startsWith(prefixedRoot) || nextChar === undefined || nextChar === '/') {
    return request;
  }
  url.pathname = url.pathname.slice(API_PREFIX.length);
  return new Request(url, request);
}

/**
 * Resolve the principal handed to the long-poll worker endpoints. Only the
 * worker task/session routes consume it, and only when an auth context exists, so other paths skip
 * `authContextToPrincipal` and avoid turning a client auth error into a spurious
 * failure on routes that never needed the principal.
 */
function resolveTaskPrincipal(
  authContext: AuthContext | undefined,
  url: URL,
): ReturnType<typeof authContextToPrincipal> | undefined {
  if (
    authContext === undefined ||
    (!url.pathname.startsWith('/v1/tasks/') && !url.pathname.startsWith('/v1/worker-sessions'))
  )
    return undefined;
  return authContextToPrincipal(authContext, WEFT_SCOPE_VOCABULARY);
}

export async function handleServerFetchRequest(
  server: ServerHandle<WebSocketData>,
  context: ServerContext,
  options: ServerFetchOptions,
  originalRequest: Request,
): Promise<Response | undefined> {
  // CORS preflight is answered before authentication: browsers never attach
  // credentials to an `OPTIONS` preflight, so auth-gating it would reject every
  // legitimate cross-origin request. The handler is stateless and bounded.
  if (context.corsPolicy !== null && isPreflightRequest(originalRequest)) {
    return buildPreflightResponse(context.corsPolicy, originalRequest);
  }

  const response = await dispatchServerFetchRequest(server, context, options, originalRequest);

  // Decorate actual (non-preflight) responses with CORS headers for allowed
  // origins. `undefined` (no response produced) is passed through untouched.
  if (context.corsPolicy !== null && response !== undefined) {
    return decorateResponseWithCors(context.corsPolicy, originalRequest, response);
  }
  return response;
}

async function dispatchServerFetchRequest(
  server: ServerHandle<WebSocketData>,
  context: ServerContext,
  options: ServerFetchOptions,
  originalRequest: Request,
): Promise<Response | undefined> {
  // Strip the external `/api` prefix before anything else (auth, WS upgrade,
  // `/mcp` & `/jsonrpc` literals, REST/direct dispatch) so every downstream
  // matcher stays canonical and root-relative.
  const request = stripApiPrefix(originalRequest);
  const url = new URL(request.url);

  // Authenticate, then rate-limit. Either step can short-circuit with a
  // response (401 / 429); otherwise the gate yields the resolved auth context.
  // Pass originalRequest for IP lookup — the rewritten request from
  // stripApiPrefix loses Bun's socket handle, so requestIP returns null on it.
  const gate = await gateRequest(server, context, request, originalRequest);
  if (gate.response !== null) {
    return gate.response;
  }
  const authentication = gate.authentication;

  // `handleWebSocketUpgrade` resolves the principal only after the
  // Upgrade-header check and only for WebSocket endpoints that need
  // connection-level authorization. This keeps jwt-without-claims throws
  // out of the HTTP POST `/jsonrpc` path (which has its own try/catch that
  // maps the failure to a -32603 error envelope) while still rejecting raw
  // watch/stream sockets without `events:read` / `streams:read`.
  //
  // The *original* request is handed to `server.upgrade()` — a rebuilt
  // `Request` (from `stripApiPrefix`) loses Bun's internal upgrade handle, so
  // upgrading the synthetic copy fails. Routing/classification still uses the
  // canonical stripped `url`, so `/api/v1/...` sockets match the same patterns.
  const websocketResponse = handleWebSocketUpgrade(
    server,
    context,
    options,
    originalRequest,
    url,
    authentication.authContext,
  );
  if (websocketResponse !== null) {
    return websocketResponse;
  }

  if (url.pathname === MCP_STREAMABLE_HTTP_PATH) {
    return handleMcpHttpRequest({
      request,
      endpoint: context.mcpEndpoint,
      authRequired: context.authenticatorPromise !== null,
      ...(authentication.authContext !== undefined
        ? { principal: authContextToPrincipal(authentication.authContext, WEFT_SCOPE_VOCABULARY) }
        : {}),
      ...(options.publicOrigin !== undefined ? { publicOrigin: options.publicOrigin } : {}),
      ...(options.trustedHosts !== undefined ? { trustedHosts: options.trustedHosts } : {}),
    });
  }

  const taskPrincipal = resolveTaskPrincipal(authentication.authContext, url);
  const workerSessionResponse = await handleWorkerSessionRequest(
    context,
    options,
    request,
    url,
    taskPrincipal,
  );
  if (workerSessionResponse !== null) {
    return workerSessionResponse;
  }

  const taskPollResponse = await handleTaskPollRequest(
    context,
    options,
    request,
    url,
    taskPrincipal,
  );
  if (taskPollResponse !== null) {
    return taskPollResponse;
  }

  const taskResultResponse = await handleTaskResultRequest(
    context,
    options,
    request,
    url,
    taskPrincipal,
  );
  if (taskResultResponse !== null) {
    return taskResultResponse;
  }

  const taskHeartbeatResponse = await handleTaskHeartbeatRequest(
    context,
    options,
    request,
    url,
    taskPrincipal,
  );
  if (taskHeartbeatResponse !== null) {
    return taskHeartbeatResponse;
  }

  // JSON-RPC HTTP endpoint. Claimed here so `handleRequest` doesn't
  // see `/jsonrpc` and return 404 from its REST route table. The
  // adapter enforces method (POST only) and content-type internally.
  //
  // Wrap `authContextToPrincipal` + the adapter call in a try/catch so
  // that an authenticator-contract violation (e.g., `{method: 'jwt',
  // claims: undefined}` reaching the pipeline) maps to a 500 JSON-RPC
  // error envelope instead of escaping as an uncaught exception.
  // `handleRequest`'s REST path already does this via its own inner
  // try/catch; `/jsonrpc` has no such boundary without this wrapping.
  if (url.pathname === JSON_RPC_PATH) {
    return handleJsonRpcHttpRequestSafely({
      request,
      registry: context.liveOperationRegistry,
      engine: options.engine as Engine, // registry-erase back to plain Engine, see ServerFetchOptions.engine's JSDoc / #708
      authContext: authentication.authContext,
      ...(options.maxRequestBodyBytes !== undefined
        ? { maxBodyBytes: options.maxRequestBodyBytes }
        : {}),
    });
  }

  return handleRequest(
    request,
    options.engine,
    buildHandlerOptions(context, options, authentication),
  );
}

/**
 * Assemble the platform-agnostic `handleRequest` options. Under
 * `exactOptionalPropertyTypes` we can't spread `undefined` values into
 * an options object whose fields are `T?: U` (not `T?: U | undefined`),
 * so each optional field is attached only when present.
 */
function buildHandlerOptions(
  context: ServerContext,
  options: ServerFetchOptions,
  authentication: { authContext?: AuthContext },
): HandlerOptions {
  return {
    ...(authentication.authContext !== undefined
      ? { authContext: authentication.authContext }
      : {}),
    ...(options.prometheusExporter !== undefined
      ? { prometheusExporter: options.prometheusExporter }
      : {}),
    ...(options.discoveryInfo !== undefined ? { discoveryInfo: options.discoveryInfo } : {}),
    ...(options.publicOrigin !== undefined ? { publicOrigin: options.publicOrigin } : {}),
    ...(options.trustedHosts !== undefined ? { trustedHosts: options.trustedHosts } : {}),
    ...(options.maxRequestBodyBytes !== undefined
      ? { maxRequestBodyBytes: options.maxRequestBodyBytes }
      : {}),
    operationRegistry: context.liveOperationRegistry,
    restBindings: context.liveRestBindings,
    workflowEventFeed: context.watchEventFeed,
    fleetEventFeed: context.fleetEventFeed,
    acquireWorkflowStreamConnection: (workflowId) =>
      acquireWorkflowStreamConnection(context, workflowId),
    acquireFleetEventSubscriber: () => acquireFleetSseConnection(context),
    acquireWorkflowEventSubscriber: () => acquireWorkflowSseConnection(context),
    supportedAuthenticationSchemes: context.supportedAuthenticationSchemes,
  };
}

export function createServerWebSocketHandlers(
  context: ServerContext,
  options: ServerFetchOptions,
  cleanupWorkflowIndex: (operationId: string) => void,
): {
  open: (ws: Socket<WebSocketData>) => void;
  message: (ws: Socket<WebSocketData>, rawMessage: string | Uint8Array) => void;
  close: (ws: Socket<WebSocketData>) => void;
} {
  return {
    open(ws) {
      const { pathname, connectionType, workflowId } = ws.data;
      if (connectionType === 'watch' && workflowId && !addWatchSocket(context, workflowId, ws)) {
        return;
      }
      if (connectionType === 'watch' && workflowId) {
        ws.data.workflowWebSocketConnectionLease = acquireWorkflowWebSocketConnection(context);
        ws.data.watchReplayInProgress = true;
        ws.data.pendingWatchMessages = [];
        void replayWatchEvents(context, options.engine as Engine, ws, workflowId); // see ServerFetchOptions.engine's JSDoc / #708
      }

      // Worker sockets ride Bun pub/sub by pathname. Stream and watch sockets
      // do not: `serve()` wires delivery through per-workflow socket
      // registries so reconnect replay can buffer concurrent live frames.
      if (
        pathname &&
        connectionType !== 'stream' &&
        connectionType !== 'watch' &&
        connectionType !== 'jsonrpc'
      ) {
        ws.subscribe(pathname);
      }

      // Stream sockets track replay state individually so reconnects can
      // catch up from durable storage without duplicate live tokens.
      if (connectionType === 'stream' && workflowId) {
        ws.data.streamReplayInProgress = true;
        ws.data.pendingStreamMessages = [];
        if (!addStreamSocket(context, workflowId, ws)) {
          return;
        }
        ws.data.workflowWebSocketConnectionLease = acquireWorkflowWebSocketConnection(context);
        void replayTokenStream(context, options.engine as Engine, ws, workflowId); // see ServerFetchOptions.engine's JSDoc / #708
      }

      if (connectionType === 'jsonrpc') {
        openJsonRpcWebSocketSession({
          ws,
          registry: context.liveOperationRegistry,
          engine: options.engine,
          feed: context.workflowEventFeed,
          fleetFeed: context.fleetEventFeed,
          acquireWorkflowSubscription: () => acquireWorkflowWebSocketConnection(context),
          acquireFleetSubscription: () => acquireFleetWebSocketConnection(context),
          activeSessions: context.activeJsonRpcSessions,
        });
        return;
      }
    },
    message(ws, rawMessage) {
      // Explicit dispatch on connection type so control flow is
      // visible in the handler (rather than threaded through
      // helper bool returns). `stream`/`watch`/`generic`
      // connections do not receive client → server messages — the
      // stream/watch paths are unidirectional server → client —
      // so there's no branch for them.
      switch (ws.data.connectionType) {
        case 'jsonrpc':
          handleJsonRpcWebSocketMessage(ws, rawMessage);
          return;
        case 'worker':
          handleWorkerWebSocketMessage(context, options, ws, rawMessage, cleanupWorkflowIndex);
          return;
        case 'stream':
        case 'watch':
        case 'generic':
          return;
      }
    },
    close(ws) {
      if (ws.data.connectionType === 'jsonrpc') {
        closeJsonRpcWebSocketSession({
          session: ws.data.jsonRpcSession,
          activeSessions: context.activeJsonRpcSessions,
        });
        return;
      }

      if (ws.data.connectionType === 'stream') {
        removeStreamSocket(context, ws);
        removeWorkflowStreamConnection(context, ws);
      }

      if (ws.data.connectionType === 'watch') {
        removeWatchSocket(context, ws);
        removeWorkflowStreamConnection(context, ws);
      }

      ws.data.workflowWebSocketConnectionLease?.release();
      delete ws.data.workflowWebSocketConnectionLease;

      const workerId = ws.data.workerId;
      if (workerId) {
        // Stale-socket guard: if the worker already reconnected with a fresh
        // socket, this close event is for the displaced connection — skip
        // cleanup entirely. Object identity is sufficient because
        // `workerSockets[workerId]` is only ever populated on successful
        // register and Bun's `ServerWebSocket` instances are unique per
        // upgrade.
        if (context.workerSockets.get(workerId) !== ws) {
          console.warn(
            `[weft] Ignoring stale socket close for worker "${workerId}" — already reconnected`,
          );
          return;
        }

        // Reconnect grace period: defer the requeue so a same-`workerId`
        // re-register inside the window keeps its in-flight work. `0`
        // disables the grace period and runs the requeue inline.
        //
        // A stopping server also runs it inline: `server.stop()` closes
        // worker sockets only after its timer-clearing disposer has already
        // emptied `pendingWorkerRequeues`, so a grace timer armed here would
        // outlive the server and fire against its torn-down registry.
        // `runWorkerDisconnectRequeue` itself skips the durable forfeit once
        // `context.stopping` is set.
        if (context.workerReconnectGracePeriodMs <= 0 || context.stopping) {
          void runWorkerDisconnectRequeue(context, options, workerId, cleanupWorkflowIndex);
          return;
        }

        // Cancel any previously-scheduled requeue for this worker before
        // scheduling a new one (defensive — close should only fire once per
        // socket, but a future change could break that invariant silently).
        //
        // Contract this grace branch owns (COR-220): the disconnected
        // `WorkerInfo` entry in `context.registry` is deliberately left
        // UNTOUCHED here — no `unregister()`, no mutation of its
        // `sessionGeneration` — for as long as this timer is pending.
        // `resolveReconnectProof` (`websocket-worker-registration.ts`) reads
        // `context.registry.sessionIdentity(workerId)` during that window to
        // decide whether a reconnecting `register` PROVES a resume of this
        // exact session; a future change that cleans up the registry entry
        // any earlier than the timer firing (or the proof succeeding) would
        // silently make every reconnect look unproven.
        const existing = context.pendingWorkerRequeues.get(workerId);
        if (existing !== undefined) clearTimeout(existing.timer);

        // A closed socket is no longer a live worker connection even while its
        // registry entry remains available for reconnect proof. Remove the
        // transport from the live-socket map now; the pending entry and
        // registry identity preserve the grace-period reconnect semantics.
        context.workerSockets.delete(workerId);
        context.connectionCounts.workers = context.workerSockets.size;
        context.refreshConnectionMetrics();

        const timer = setTimeout(() => {
          context.pendingWorkerRequeues.delete(workerId);
          // Re-verify: another register may have completed during the grace
          // period. If so, the fresh socket is back in `workerSockets` and the
          // timer becomes a no-op.
          if (context.workerSockets.has(workerId)) return;
          void runWorkerDisconnectRequeue(context, options, workerId, cleanupWorkflowIndex);
        }, context.workerReconnectGracePeriodMs);
        context.pendingWorkerRequeues.set(workerId, {
          timer,
          endsAt: Date.now() + context.workerReconnectGracePeriodMs,
        });
      }
    },
  };
}
