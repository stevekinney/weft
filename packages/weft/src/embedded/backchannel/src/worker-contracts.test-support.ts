import type {
  WorkerHeartbeat,
  WorkerRegistrationRequest,
  WorkerRegistrationResponse,
  WorkerSessionRecord,
} from './worker-contracts.ts';

const connections = [
  {
    kind: 'model',
    reference: { scope: 'scope-main', id: 'model-connection-1' },
    summary: { label: 'Primary model', availability: 'available' },
  },
  {
    kind: 'harness',
    reference: { scope: 'scope-main', id: 'harness-connection-1' },
    summary: { label: 'Review harness', availability: 'unknown' },
  },
] as const satisfies WorkerRegistrationRequest['connections'];

/** A Weft Worker registration, in the shape every engine shares. */
export const weftRegistrationRequest = {
  version: 1,
  kind: 'worker-registration-request',
  installationId: 'installation-1',
  bindingId: 'binding-1',
  workerId: 'worker-weft-1',
  engine: {
    kind: 'weft',
    protocolVersion: 8,
    manifestDigest: 'sha256:41d0e2c3a1b2d3e4f5061728394a5b6c7d8e9f00112233445566778899aabbcc',
  },
  runtime: { name: 'bun', version: '1.3.14' },
  sdkVersion: '0.18.0',
  deployment: { name: 'payments', buildId: '2026-05-12.1' },
  activities: ['sendEmail', 'chargeCard'],
  concurrency: 10,
  capabilities: ['cancellation', 'model-access'],
  connections,
} as const satisfies WorkerRegistrationRequest;

/** A Temporal Activity host registration under the same schema. */
export const temporalRegistrationRequest = {
  version: 1,
  kind: 'worker-registration-request',
  installationId: 'installation-1',
  bindingId: 'binding-1',
  workerId: 'worker-temporal-1',
  engine: { kind: 'temporal', namespace: 'payments', taskQueue: 'activities' },
  runtime: { name: 'node', version: '24.1.0' },
  sdkVersion: '1.13.0',
  deployment: { name: 'payments', buildId: '2026-05-12.1' },
  activities: ['sendEmail'],
  concurrency: 4,
  capabilities: ['graceful-drain'],
  connections: [],
} as const satisfies WorkerRegistrationRequest;

/**
 * The runtime identity Weft reports, typed structurally from `WorkerRuntimeIdentity`
 * (`packages/weft/src/worker/manifest/types.ts`), which this package must not import. Weft sends an
 * empty `version` on a runtime that exposes none, such as a browser or edge worker.
 */
const weftBrowserRuntime = { name: 'browser', version: '' } as const satisfies {
  readonly name: string;
  readonly version: string;
};

/** A Weft browser-worker registration, whose runtime has no version. */
export const weftBrowserRegistrationRequest = {
  ...weftRegistrationRequest,
  workerId: 'worker-weft-browser-1',
  runtime: weftBrowserRuntime,
  capabilities: [],
  connections: [],
} as const satisfies WorkerRegistrationRequest;

/** A Weft registration whose build identifier is the artifact digest, as Weft assigns it. */
export const weftDigestBuildRegistrationRequest = {
  ...weftRegistrationRequest,
  workerId: 'worker-weft-digest-1',
  deployment: {
    name: 'payments',
    buildId: 'sha256:41d0e2c3a1b2d3e4f5061728394a5b6c7d8e9f00112233445566778899aabbcc',
    artifactDigest: 'sha256:41d0e2c3a1b2d3e4f5061728394a5b6c7d8e9f00112233445566778899aabbcc',
  },
} as const satisfies WorkerRegistrationRequest;

/** What the control plane answers to the Weft request: model access is granted, cancellation is not decided. */
export const acceptedRegistrationResponse = {
  version: 1,
  kind: 'worker-registration-response',
  outcome: 'accepted',
  registrationId: 'registration-1',
  scope: 'scope-main',
  generation: 3,
  supersedesGeneration: 2,
  acceptedActivities: ['sendEmail'],
  concurrency: 8,
  verifiedConnections: [{ scope: 'scope-main', id: 'model-connection-1' }],
  capabilityGrants: [{ capability: 'model-access', decision: 'granted' }],
  heartbeat: { intervalMilliseconds: 10_000, freshnessMilliseconds: 30_000 },
  registeredAt: 1_778_608_949_187,
} as const satisfies WorkerRegistrationResponse;

/** A heartbeat for generation 3. */
export const heartbeat = {
  version: 1,
  kind: 'worker-heartbeat',
  registrationId: 'registration-1',
  generation: 3,
  sequence: 5,
  state: 'ready',
  inFlight: 2,
} as const satisfies WorkerHeartbeat;

/** The control-plane record for generation 3 after four heartbeats. */
export const sessionRecord = {
  version: 1,
  kind: 'worker-session-record',
  scope: 'scope-main',
  installationId: 'installation-1',
  bindingId: 'binding-1',
  registrationId: 'registration-1',
  workerId: 'worker-weft-1',
  generation: 3,
  lifecycle: 'active',
  registeredAt: 1_778_608_949_187,
  lastSeenAt: 1_778_608_979_187,
  lastSequence: 4,
  heartbeat: { intervalMilliseconds: 10_000, freshnessMilliseconds: 30_000 },
  grants: [{ capability: 'model-access', decision: 'granted' }],
  accepted: {
    activities: ['sendEmail'],
    concurrency: 8,
    verifiedConnections: [{ scope: 'scope-main', id: 'model-connection-1' }],
  },
  claims: {
    engine: weftRegistrationRequest.engine,
    runtime: weftRegistrationRequest.runtime,
    sdkVersion: weftRegistrationRequest.sdkVersion,
    deployment: weftRegistrationRequest.deployment,
    activities: weftRegistrationRequest.activities,
    concurrency: weftRegistrationRequest.concurrency,
    capabilities: weftRegistrationRequest.capabilities,
    connections,
  },
} as const satisfies WorkerSessionRecord;

/** Every canonical example, for the sentinel scan and the documentation. */
export const canonicalExamples = {
  weftRegistrationRequest,
  weftBrowserRegistrationRequest,
  weftDigestBuildRegistrationRequest,
  temporalRegistrationRequest,
  acceptedRegistrationResponse,
  heartbeat,
  sessionRecord,
} as const;
