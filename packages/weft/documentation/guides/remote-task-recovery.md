# Remote task recovery and result adoption

A remote worker can finish an activity while the server is restarting. It can also return an old result after the same task has been reassigned. Weft keeps one durable task record so each transition can prove which state and attempt it is changing.

The **task ledger** is that authoritative record. Queue entries, worker capacity, and deadline indexes help the server find work; they are rebuilt from the ledger after restart. This guide covers the server side of [remote workers](remote-workers.md), including readiness, retries, result adoption, and the limits of recovery.

## Starting the server

Use durable storage and await the server's readiness promise before advertising the task plane as healthy. The server needs atomic `conditionalBatch` storage operations to fence task transitions.

```typescript
import { Engine, serve } from '@lostgradient/weft';
import { BunSQLiteStorage } from '@lostgradient/storage-bun-sqlite';
import { bunServerHost } from '@lostgradient/weft/bun';

await using storage = new BunSQLiteStorage('./remote-tasks.db');
await using engine = await Engine.create({ storage, workflows: {} });
await using server = serve({
  host: bunServerHost,
  engine,
  hostname: '127.0.0.1',
  port: 7233,
  auth: { apiKeys: [crypto.randomUUID()], defaultApiKeyScopes: ['workers:write'] },
  trustedHosts: ['127.0.0.1'],
});

await server.ready;
console.log(`Remote task recovery finished at ${server.url}`);
```

This local readiness example generates an ephemeral authentication key and binds only to loopback. A deployed host should supply its configured credentials and public origin or trusted hosts; workers need the corresponding authenticated connection described in the [wire protocol](../reference/remote-worker-protocol.md#authentication).

Dispatch, worker registration, and long-poll claim and result handling also wait for recovery internally. Listening on a port does not mean the recovery scan has finished. A storage iterator failure rejects readiness; inspect storage availability before restarting admission.

Malformed records and individual recovery failures are logged and skipped so the scan can inspect other records. Read those errors even if readiness resolves: readiness does not certify that every stored record was valid or recoverable.

## The state model

| Durable state  | Meaning                                                        | Restart behavior                                                                                      |
| -------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `queued`       | Waiting for a worker, possibly until `availableAt`             | Reconstruct delayed or immediately eligible dispatch                                                  |
| `leased`       | One worker attempt owns the task until its deadline            | Restore ownership and deadline tracking; expired attempts enter normal requeue or exhaustion handling |
| `completing`   | A result digest has been accepted but completion is unfinished | Restore ownership so redelivery can finish the transition                                             |
| `cancelling`   | Cancellation intent has been recorded for a leased attempt     | Restore ownership; the record alone does not prove the worker stopped                                 |
| `terminal`     | Resolved, cancelled, or retries exhausted                      | Retain the outcome until explicit adoption and retention policy permit removal                        |
| `deadLettered` | Completion could not be durably finished                       | Preserve the failure for inspection                                                                   |

Delayed work is a queued record with an `availableAt` timestamp, not a separate state and not merely a process-local timeout. Losing the timer does not erase its eligibility time. Priority, retry policy, headers, queue, workflow identity, and execution requirements travel with the durable record through reassignment.

Every conditional transition checks the prior record and attempt identity. Reservation also accounts for worker capacity so two asynchronous dispatches cannot both consume the same available slot. A rejected transition means another actor changed the authoritative state; it is not permission to overwrite the record.

## Attempts and worker identity

An `operationId` identifies the task. An `attemptToken` identifies one assignment of that task. Reassigning to the same `workerId` still produces a different attempt, so checking only the worker identifier would accept stale results.

Workers must echo the assigned token on results. The server rejects stale or missing ownership credentials. Keep the optional dispatched `workflowRevision` distinct from an execution requirement: the former identifies the originating workflow run, while the latter constrains which worker may execute the task. The [wire protocol](../reference/remote-worker-protocol.md) specifies the different revision-echo rules for WebSocket and long-poll results.

Worker readiness also has an identity boundary. A socket opening is followed by manifest validation and `registerAck`. The manifest separates protocol and SDK versions, runtime identity, deployment name, build, artifact digest, and workflow contracts. Reusing a deployment name and build identifier with a different artifact digest is a registration conflict. A declared capability never grants authorization.

For production artifact identity, construct a manifest from registered workflows with `buildWorkerManifestFromRegistry()` and supply a digest of the executable artifact. The default `declared-shape:` digest describes declared names; it does not prove which executable bytes the worker loaded. The [worker API reference](../reference/api-workers.md#canonical-worker-manifest) covers parsing, canonical hashing, execution identity, and manifest construction. Apply `workerAdmissionPolicy` when the host needs additional admission restrictions after authentication and manifest validation.

## Attempt history and provenance

The task ledger's `RemoteTaskRecord` holds exactly one CURRENT state per `operationId`—every transition overwrites it in place. A separate, durable, append-only record—`TaskAttemptRecord`—retains every past attempt, keyed by `(operationId, attemptTokenDigest)`. It is written in the same conditional batch as the claim, heartbeat, cancellation, requeue, completion, and dead-letter transitions that touch it, so it never drifts from the ledger it describes: a lost compare-and-swap on the ledger leaves no orphaned attempt record, and a successful transition never leaves the ledger updated with stale attempt history.

`server.getTaskResult()` (above) omits attempt history entirely—it is a public, session-free projection. Read attempt history through the `weft.tasks.get` operation (`GET /api/v1/tasks/detail/:operationId`) instead, whose response includes an `attempts` array, oldest first:

```ts
import type {
  ClientOperationTypes,
  WorkerExecutionIdentity,
  WorkerExecutionRequirement,
} from '@lostgradient/weft';

type TaskAttempt = ClientOperationTypes['weft.tasks.get']['output']['attempts'][number];

declare const executionIdentity: WorkerExecutionIdentity;
declare const executionRequirement: WorkerExecutionRequirement;

const attempt: TaskAttempt = {
  attempt: 2,
  attemptTokenDigest: 'sha256:…', // sha256Hex(attemptToken)—never the raw token
  sessionGeneration: 1,
  executionIdentity, // the worker that ACTUALLY executed this attempt
  executionRequirement, // the routing constraint the DISPATCH declared
  claimedAt: 1_760_000_000_000, // epoch ms
  disposition: 'resolved', // 'leased' | 'requeued' | 'retryExhausted' | 'resolved' | 'cancelled' | 'deadLettered'
  dispositionAt: 1_760_000_004_000, // epoch ms
  dispositionReason: 'completed',
  lastHeartbeatAt: 1_760_000_003_000, // epoch ms
};
```

Keep `executionRequirement` and `executionIdentity` distinct, the same distinction the wire protocol draws for dispatch-time routing: `executionRequirement` is the constraint a task's dispatch declared (for example, "must run on deployment `checkout`"), while `executionIdentity` is the worker that actually claimed and ran that specific attempt. They usually agree; when a requirement is loose (or absent) a retry can land on a different build entirely, which is exactly what the `attempts` array's per-attempt `executionIdentity` lets a caller see. A long-poll attempt never has an `executionIdentity`—no registered manifest exists to build one from—and `attemptTokenDigest` is always a digest, never the fencing token itself, in every diagnostic and API surface that exposes attempt history.

**Reading a cross-build retry.** Because `attempts` is ordered oldest first, comparing consecutive entries' `executionIdentity.buildId` (or `.artifactDigest`) tells you whether a retry moved to a different build:

```ts
import type { ClientOperationTypes } from '@lostgradient/weft';

declare const taskDetail: ClientOperationTypes['weft.tasks.get']['output'];

const attempts = taskDetail.attempts;
for (let i = 1; i < attempts.length; i++) {
  const previous = attempts[i - 1]?.executionIdentity;
  const current = attempts[i]?.executionIdentity;
  if (previous && current && previous.buildId !== current.buildId) {
    console.warn(`attempt ${attempts[i]!.attempt} retried onto a different build`);
  }
}
```

The engine reports the same comparison as it happens, live, through the `task:attempt-transition` event (`TaskAttemptTransitionEvent`)—fired once per successful claim, on both transports, after the durable write above lands:

```ts
import { Engine, TaskAttemptTransitionEvent } from '@lostgradient/weft';

declare const engine: Engine;

engine.addEventListener(TaskAttemptTransitionEvent.type, (event) => {
  if (event.crossBuildRetry) {
    console.warn(
      `${event.operationId} attempt ${event.attempt} retried from build ${event.previousExecutionIdentity?.buildId} to ${event.executionIdentity?.buildId}`,
    );
  }
});
```

`weft.tasks.diagnostics` (the [worker API reference](../reference/api-workers.md#get-apiv1tasksdiagnostics)) exposes the same `executionIdentity` fields as bounded query filters—`deploymentName`, `buildId`, `artifactDigest`, `workerId`, and `workflowRevision`—for finding which in-flight or recent tasks touched a given build or worker without reconstructing the join yourself.

**Retention.** Attempt records follow the same task-level retention as the ledger record they belong to: `serve({ taskRetentionWindowMs })` reaps an operation's ENTIRE attempt history in the same bounded delete as its adopted terminal ledger record—never independently, and never partially. There is no separate per-attempt retention setting. An unadopted terminal record's attempt history is retained for exactly as long as the terminal record itself is (see "Adoption and retention" below).

## Result delivery history

An attempt's `disposition` above is what the ledger decided. It does not say what each delivery of that attempt's result was told on the wire. A worker that lost its `taskResultAck` and resent the same result has two deliveries, the first acknowledged `applied` and the second `duplicate`, and one `resolved` attempt. Read the deliveries through `weft.tasks.deliveries` (`GET /api/v1/tasks/detail/:operationId/deliveries`, scope `system:read`):

```ts
import type { ClientOperationTypes } from '@lostgradient/weft';

type TaskResultDelivery =
  ClientOperationTypes['weft.tasks.deliveries']['output']['deliveries'][number];

const deliveries: TaskResultDelivery[] = [
  {
    attempt: 1, // the matching attempt; absent for a token the ledger never issued
    attemptTokenDigest: 'sha256:…', // sha256Hex(attemptToken)—never the raw token
    transport: 'webSocket', // or 'longPoll'
    workerId: 'worker-1',
    submittedStatus: 'completed', // or 'failed' | 'cancelled'
    receivedAt: 1_760_000_000_000, // epoch ms
    outcome: 'acknowledged',
    disposition: 'applied', // or 'duplicate' | 'dead-lettered'
    // oversizedPayload: true when the payload was too large and a synthesized failure was applied
  },
  {
    attemptTokenDigest: 'sha256:…',
    transport: 'longPoll',
    submittedStatus: 'completed',
    receivedAt: 1_760_000_001_000,
    outcome: 'rejected', // a correlated protocolError (WebSocket) or 403 (long-poll)
    // Also 'worker-mismatch', 'attempt-token-mismatch', 'queue-mismatch',
    // 'revision-mismatch', 'conflicting-content', or 'commit-rejected'.
    rejectionCode: 'stale-attempt',
    // WebSocket: the protocolError text the worker received; long-poll: server-composed
    // (see below); raw token redacted.
    reason: 'taskResult for operation "op-1" rejected — stale-attempt',
  },
];
```

The response wraps the entries, oldest first, as `{ operationId, deliveries, historyLimit, droppedCount }`. The server keeps the most recent 32 deliveries per operation. `droppedCount` counts older entries it no longer holds, so `0` means the history is complete. A submission for an operation with no ledger record is never recorded. The `operationId` comes from the worker, and recording it would let any worker create storage for arbitrary identifiers. Delivery history follows the same retention as attempt history: it is deleted in the same batch as its ledger record, by retention purge or by clearing a dead letter. Recording never changes the answer a worker receives: a storage failure is logged and dropped, and the response is the same either way. The two transports differ in when the entry is written. On WebSocket it is written after the answer is sent, so the acknowledgement is not delayed, and a read made at the same moment may not show the entry yet. On long-poll it is written before the response is returned, so the `200` or `403` waits for the write, which can take up to three compare-and-swap rounds of storage I/O. The reason for that choice is that a long-poll worker or operator who reads the history after the response arrives finds the entry for it, unless the write failed and was logged.

The `reason` text is also transport-specific. On WebSocket it is the `protocolError` message the worker received. A long-poll `403` body carries only `{ error: 'Forbidden', operationId, attemptToken, reason? }`, where `reason` is the bare code. The recorded long-poll `reason` is therefore composed by the server, for example `taskResult for operation "…" rejected — stale-attempt`, and the worker never sees that text.

Every delivery except a first-time `applied` also fires `task:result-delivery` (`TaskResultDeliveryEvent`). That covers duplicates, dead-lettered acknowledgements, and rejections. A result that dead-letters on its first delivery therefore fires both `task:dead-lettered`, for the ledger's decision, and `task:result-delivery`, for the acknowledgement the worker received. The event is client-visible, so fleet and workflow event subscribers see it live. A first-time `applied` delivery does not fire it, because every remote activity produces one and the activity's own completion already reports it.

### Dead-lettered result values

`weft.tasks.get` returns only a dead-lettered attempt's `resultDigest`. A read surface shows which result won without sending the payload to everyone who can read task state. Clearing a dead letter, or recovering its result by hand, needs the value itself. `weft.tasks.deadletters.get` (`GET /api/v1/tasks/detail/:operationId/dead-letter?maxBytes=`) returns it under a stricter access model:

- **Scope `system:admin`.** This is the scope that may clear the dead letter. Whoever may destroy the retained value may read it first, and `system:read` is not enough.
- **The value is not redacted, and nothing else is exposed.** The server cannot know the shape of an activity's return value, so no field-level redaction rule could be correct. The scope is the control. The raw attempt token, task input, and headers are never returned; `attemptTokenDigest` identifies the attempt.
- **Size-limited, never truncated.** The value is returned inline up to `maxBytes`: 64 KiB by default, 1 MiB at most. A larger value comes back as `{ kind: 'omitted', reason: 'exceeds-max-bytes', serializedBytes, maxBytes }`, and the caller can retry with a higher limit. A truncated value would look like the real one, so the server never returns one.
- **Not exposed to MCP.**

The `payload` field is `{ kind: 'value', value, serializedBytes }`, or `{ kind: 'absent' }` when the dead letter retained no value. That happens in two cases. A `failed` result has no value, and its `error` text is returned alongside. A `completed` result whose value is `undefined`, such as an activity that returns nothing, also has no value; its `pendingStatus` is `completed` and it has no `error`. Read `pendingStatus` to tell the two apart. A task that is not dead-lettered answers `NotFound`.

### Retrying a dead letter

A dead letter is a result the ledger could not store, so the activity's work may be done while its record of that work is not. `weft.tasks.deadletters.retry` (`POST /api/v1/tasks/detail/:operationId/dead-letter/retry`) is the alternative to recovering the value by hand: it puts the task back in the queue so a worker runs it again.

- **Same id, new attempt.** The task becomes `queued` under its own `operationId` with `attempt` one higher and `requeueCount` one higher. `weft.task.requeues` counts it.
- **History stays.** The dead attempt's attempt record and the delivery history are not touched, so `weft.tasks.get` shows the dead attempt (disposition `deadLettered`) beside the new one once a worker claims it. Only the retained result on the ledger record goes: after a retry, `weft.tasks.deadletters.get` answers `NotFound`. Read the value first if you want to keep it.
- **The dead attempt is fenced off.** A result or heartbeat carrying the old attempt token is refused, as for any attempt that no longer holds the task.
- **Scope `system:admin`**, the same as reading or clearing the dead letter.
- **Refused, not repeated.** Only a dead-lettered task can be retried. A task in any other state, a task that was cleared, a dead letter that is no longer the `attemptTokenDigest` the caller passed, and a task whose workflow has finished are all refused, and a refusal changes nothing. Two simultaneous retries queue the task once.
- **The activity runs again.** Side effects of the dead attempt, such as a charge it already made, happen a second time unless the activity is idempotent. `retryPolicy.maxAttempts` is not consulted, so an exhausted task stays retryable.

A running server dispatches the queued task immediately. If that immediate dispatch is refused, for example because the workflow's revision moved, the task stays `queued` and the ledger sweep tries to dispatch it again.

## Reading a result

`server.getTaskResult(operationId)` returns a public projection of the ledger. It deliberately excludes worker session and attempt credentials.

```typescript
import { serve } from '@lostgradient/weft';

declare const server: ReturnType<typeof serve>;

const result = await server.getTaskResult('invoice-42');

if (result === null) {
  console.log('No retained task record');
} else if (result.status === 'pending') {
  console.log(`Task is ${result.state}`);
} else if (result.status === 'terminal') {
  console.log(result.disposition, result.adopted);
} else {
  console.error(result.persistenceFailureReason);
}
```

A resolved result exposes `resultStatus` and `resultDigest`, plus an error when present. It does not contain the activity's result payload. The ledger proves which attempt won; it is not a durable payload mailbox. In particular, recovery of `completing` needs the worker to redeliver the matching result because only its digest was persisted there.

`null` can mean either that the task never existed or that its adopted terminal record was already reaped. Do not interpret it as proof of successful completion.

## Adoption and retention

**Adoption** is the caller's durable assertion that it has incorporated the terminal outcome. Persist your application result or workflow checkpoint first, then call `adoptTaskResult()` with the observed terminal key. A process-local read is insufficient: after a crash, the application must still know the outcome it adopted.

Resolved outcomes use `resultDigest`; cancellation and retry exhaustion use a token-safe `adoptionToken`. After your application has durably incorporated the outcome, the adoption call is:

```typescript
import { serve } from '@lostgradient/weft';

declare const server: ReturnType<typeof serve>;

const result = await server.getTaskResult('invoice-42');

if (result?.status === 'terminal') {
  const adoptionKey =
    result.disposition === 'resolved' ? result.resultDigest : result.adoptionToken;
  const adopted = await server.adoptTaskResult('invoice-42', adoptionKey);
  if (!adopted) {
    throw new Error('Task outcome changed before adoption');
  }
}
```

The application must match the observed resolved digest to the payload it incorporated. Copying the latest digest into an adoption call does not establish that relationship by itself. The engine does not automatically infer adoption from an unrelated checkpoint.

By default, terminal records are retained indefinitely. `serve({ taskRetentionWindowMs })` enables time-based reaping, but only for adopted terminal records. Unadopted outcomes remain retained regardless of age. Start with a retention window that preserves the diagnostic history your operators need; inspect adoption progress before assuming retention will bound storage growth.

## Disconnects, retries, and shutdown

A disconnect does not immediately prove that an activity failed. The server's reconnect grace window defaults to 2,000 milliseconds and temporarily excludes the disconnected worker from new routing. When a lease expires, requeue and exhaustion use the same conditional transition rules as ordinary recovery. A late completion cannot take ownership back from its successor.

Await `server.stop()` or asynchronous disposal for graceful shutdown. The server sends shutdown messages and lets connected workers drain results before closing, up to `workerShutdownTimeoutMs` (30,000 milliseconds by default). Then dispose the engine and storage. Stopping the socket first can discard the very completion messages the drain is waiting for.

The ledger does not make external activity side effects exactly-once. If an activity charged a card before its result was durably incorporated, retrying can repeat that effect. Use an idempotency key understood by the external service or a write fence in the receiving database.

## Troubleshooting

| Symptom                                    | First check                                                                              |
| ------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Port is open but worker registration waits | `server.ready` and recovery scan errors                                                  |
| Task remains queued after restart          | `availableAt`, available worker capacity, queue, and accepted execution requirements     |
| Result rejected as stale                   | Assigned `attemptToken`, worker identity, and revision echo                              |
| Task stays `completing`                    | Whether the worker can redeliver the matching result payload                             |
| Terminal records keep growing              | Adoption calls and `taskRetentionWindowMs`; unadopted records are intentionally retained |
| Deployment registration conflicts          | A reused build identifier with different artifact bytes                                  |

The [result projection](../../src/server/runtime/task-result-view.ts), [recovery path](../../src/server/runtime/task-ledger-recovery.ts), and [server options](../../src/server/index.ts) define the current behavior. Verify changes with:

```bash
bun test packages/weft/src/core/task-ledger/task-ledger-transitions.test.ts packages/weft/src/server/runtime/task-ledger-recovery.test.ts packages/weft/src/server/runtime/task-result-view.test.ts
```
