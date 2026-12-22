import type {
  WorkerActivityRequest,
  WorkerCapability,
  WorkerEngineAdapter,
  WorkerHeartbeat,
  WorkerRegistrationRequest,
  WorkerRegistrationResponse,
} from './worker-contracts.ts';

// A heartbeat names a registration, a generation and a sequence. It has no scope to claim.
export const heartbeat: WorkerHeartbeat = {
  version: 1,
  kind: 'worker-heartbeat',
  registrationId: 'registration-1',
  generation: 1,
  sequence: 1,
  state: 'ready',
  inFlight: 0,
};

export const claimsScope: WorkerHeartbeat = {
  ...heartbeat,
  // @ts-expect-error a heartbeat cannot claim a scope.
  scope: 'scope-other',
};

export const claimsGrants: WorkerHeartbeat = {
  ...heartbeat,
  // @ts-expect-error a heartbeat cannot carry capability grants.
  capabilityGrants: [],
};

export const unsupportedVersion: WorkerHeartbeat = {
  ...heartbeat,
  // @ts-expect-error only version 1 exists.
  version: 2,
};

// A Weft and a Temporal engine share one request type, discriminated by `engine.kind`.
export const engines: WorkerRegistrationRequest['engine'][] = [
  { kind: 'weft', protocolVersion: 8 },
  { kind: 'temporal', namespace: 'payments', taskQueue: 'activities' },
  // @ts-expect-error a Temporal engine needs a task queue.
  { kind: 'temporal', namespace: 'payments' },
];

// @ts-expect-error a capability outside the closed vocabulary does not compile.
export const unknownCapability: WorkerCapability = 'admin';

// An engine adapter has no operation that downloads code or runs a shell command.
export const adapterWithShell: WorkerEngineAdapter = {
  start: async () => {},
  advertise: async () => ({
    version: 1,
    kind: 'worker-registration-request',
    installationId: 'installation-1',
    bindingId: 'binding-1',
    workerId: 'worker-1',
    engine: { kind: 'weft', protocolVersion: 8 },
    runtime: { name: 'bun', version: '1.3.14' },
    sdkVersion: '0.18.0',
    deployment: { name: 'payments', buildId: '1' },
    activities: ['sendEmail'],
    concurrency: 1,
    capabilities: [],
    connections: [],
  }),
  admit: async () => ({ admitted: true }),
  heartbeat: async () => heartbeat,
  cancel: async () => {},
  drain: async () => {},
  // @ts-expect-error an adapter has no shell operation.
  exec: async () => {},
};

// An Activity request has no engine attempt field; attempts travel separately.
export const requestWithAttempt: WorkerActivityRequest = {
  operationId: 'operation-1',
  principal: 'principal-1',
  scope: 'scope-main',
  installationId: 'installation-1',
  expectedGeneration: 1,
  activity: 'sendEmail',
  requiredCapabilities: [],
  // @ts-expect-error engine attempt details are not part of the logical request.
  attemptNumber: 1,
};

// An accepted response carries server-assigned scope and generation. A rejection carries neither.
export const rejected: WorkerRegistrationResponse = {
  version: 1,
  kind: 'worker-registration-response',
  outcome: 'rejected',
  code: 'invalid_registration',
};
export const rejectedWithScope: WorkerRegistrationResponse = {
  ...rejected,
  // @ts-expect-error a rejection assigns no scope.
  scope: 'scope-main',
};
