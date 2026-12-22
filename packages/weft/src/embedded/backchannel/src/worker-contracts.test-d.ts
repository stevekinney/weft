import type {
  WorkerCapability,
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
