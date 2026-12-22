/**
 * Public sample payloads for version 1 of the Worker contract. Every identifier is made up, and no
 * payload holds a credential. The conformance scenarios build their calls from these.
 *
 * @module worker-testing-vectors
 */

import type {
  WorkerHeartbeat,
  WorkerHeartbeatResponse,
  WorkerRegistrationRequest,
  WorkerRegistrationResponse,
} from './worker-contract-schemas.ts';
import type { WorkerPairingCommand } from './worker-pairing.ts';

const destination = {
  scopeId: '30000000-0000-4000-8000-000000000001',
  installationId: '30000000-0000-4000-8000-000000000002',
  origin: 'https://control.example.test',
} as const;

const exchange = {
  version: 1,
  ...destination,
  attemptId: '30000000-0000-4000-8000-000000000003',
} as const;

/** One valid payload of each kind, all for the same installation and attempt. */
export const workerConformanceVectors = {
  /** Starts a pairing attempt for an installation that has never been paired. */
  pairingStart: { ...exchange, kind: 'start', previousGeneration: 0 },
  /** The owner confirms that attempt. */
  pairingConfirm: { ...exchange, kind: 'confirm', generation: 1 },
  /** The initiating machine claims that attempt. */
  pairingClaim: { ...exchange, kind: 'claim', generation: 1 },
  /** A registration request for one Activity. */
  registrationRequest: {
    version: 1,
    kind: 'worker-registration-request',
    installationId: destination.installationId,
    bindingId: 'binding-1',
    workerId: 'worker-1',
    engine: { kind: 'temporal', namespace: 'conformance', taskQueue: 'activities' },
    runtime: { name: 'node', version: '24.1.0' },
    sdkVersion: '1.13.0',
    deployment: { name: 'conformance', buildId: 'build-1' },
    activities: ['sendEmail'],
    concurrency: 4,
    capabilities: [],
    connections: [],
  },
  /** The accepted answer to that request. */
  registrationResponse: {
    version: 1,
    kind: 'worker-registration-response',
    outcome: 'accepted',
    registrationId: 'registration-1',
    scope: destination.scopeId,
    generation: 1,
    acceptedActivities: ['sendEmail'],
    concurrency: 4,
    verifiedConnections: [],
    capabilityGrants: [],
    heartbeat: { intervalMilliseconds: 10_000, freshnessMilliseconds: 30_000 },
    registeredAt: 1_800_000_000_000,
  },
  /** The first heartbeat of that registration. */
  heartbeat: {
    version: 1,
    kind: 'worker-heartbeat',
    registrationId: 'registration-1',
    generation: 1,
    sequence: 1,
    state: 'ready',
    inFlight: 0,
  },
  /** The accepted answer to that heartbeat. */
  heartbeatResponse: {
    version: 1,
    kind: 'worker-heartbeat-response',
    outcome: 'accepted',
    sequence: 1,
    lastSeenAt: 1_800_000_000_000,
  },
} as const satisfies {
  pairingStart: WorkerPairingCommand;
  pairingConfirm: WorkerPairingCommand;
  pairingClaim: WorkerPairingCommand;
  registrationRequest: WorkerRegistrationRequest;
  registrationResponse: WorkerRegistrationResponse;
  heartbeat: WorkerHeartbeat;
  heartbeatResponse: WorkerHeartbeatResponse;
};
