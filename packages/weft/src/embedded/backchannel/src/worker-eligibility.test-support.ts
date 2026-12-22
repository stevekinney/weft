import {
  dispatchWorkerActivity,
  selectWorkerCandidate,
  type WorkerActivityAttempt,
  type WorkerActivityRequest,
  type WorkerAdapterContext,
  type WorkerAdmission,
  type WorkerCallerGrant,
  type WorkerCandidate,
  type WorkerConnectionState,
  type WorkerDispatchResult,
  type WorkerEligibilitySnapshot,
  type WorkerEngineAdapter,
  type WorkerSelection,
  type WorkerSessionRecord,
} from './worker-contracts.ts';

import {
  heartbeat,
  sessionRecord,
  temporalRegistrationRequest,
  weftRegistrationRequest,
} from './worker-contracts.test-support.ts';

/** The control plane's clock when the fixture Worker last reported (`sessionRecord.lastSeenAt`). */
export const lastSeenAt = 1_778_608_979_187;
/** One freshness window, from `sessionRecord.heartbeat`. */
export const freshnessWindow = 30_000;

export const modelConnection = { scope: 'scope-main', id: 'model-connection-1' } as const;
export const otherConnection = { scope: 'scope-main', id: 'model-connection-2' } as const;

/** An authorized request that the fixture Worker satisfies in every respect. */
export const request = {
  operationId: 'operation-1',
  principal: 'principal-1',
  scope: 'scope-main',
  installationId: 'installation-1',
  expectedGeneration: 3,
  activity: 'sendEmail',
  requiredCapabilities: ['model-access'],
  runtimes: ['bun', 'node'],
  connection: { reference: modelConnection, revision: 7 },
  billingIntent: 'billing-intent-1',
} as const satisfies WorkerActivityRequest;

export const attempt = {
  engineActivityId: 'engine-activity-1',
  attemptNumber: 1,
} as const satisfies WorkerActivityAttempt;

/** A grant that covers `request` exactly, and also covers a second connection and billing intent. */
export const grant = {
  principal: 'principal-1',
  scope: 'scope-main',
  revoked: false,
  // `refundCard` is granted but no Worker claims it.
  activities: ['sendEmail', 'chargeCard', 'refundCard'],
  capabilities: ['model-access'],
  connections: [modelConnection, otherConnection],
  billingIntents: ['billing-intent-1', 'billing-intent-2'],
} as const satisfies WorkerCallerGrant;

export const connections = [
  { reference: modelConnection, revision: 7, status: 'available' },
  { reference: otherConnection, revision: 1, status: 'available' },
] as const satisfies readonly WorkerConnectionState[];

/** The fixture Worker: `sessionRecord`, which a test mutates only through {@link recordWith}. */
export const baseRecord: WorkerSessionRecord = sessionRecord;

/** A second record whose only difference from `baseRecord` is the engine it reports. */
export const temporalRecord: WorkerSessionRecord = {
  ...baseRecord,
  claims: { ...baseRecord.claims, engine: temporalRegistrationRequest.engine },
};

/** Returns `baseRecord` with top-level fields replaced. */
export function recordWith(overrides: Partial<WorkerSessionRecord>): WorkerSessionRecord {
  return { ...baseRecord, ...overrides };
}

/** Returns `baseRecord` with fields of `accepted` replaced. */
export function acceptedWith(overrides: Partial<WorkerSessionRecord['accepted']>) {
  return recordWith({ accepted: { ...baseRecord.accepted, ...overrides } });
}

/** Returns `baseRecord` with fields of `claims` replaced. */
export function claimsWith(overrides: Partial<WorkerSessionRecord['claims']>) {
  return recordWith({ claims: { ...baseRecord.claims, ...overrides } });
}

/** Wraps a record as a candidate with local permission enabled and nothing in flight. */
export function candidateOf(
  record: WorkerSessionRecord,
  overrides: Partial<Omit<WorkerCandidate, 'record'>> = {},
): WorkerCandidate {
  return { record, localPermission: 'enabled', inFlight: 0, ...overrides };
}

/** A snapshot at the instant the fixture Worker is one second past its last heartbeat. */
export function snapshotOf(
  overrides: Partial<WorkerEligibilitySnapshot> = {},
): WorkerEligibilitySnapshot {
  return {
    grant,
    connections,
    candidates: [candidateOf(baseRecord)],
    now: lastSeenAt + 1000,
    ...overrides,
  };
}

/** What a mock adapter was asked, in order, for the invocation log. */
type AdapterCall = Readonly<{ method: keyof WorkerEngineAdapter; operationId?: string }>;

/** A typed mock adapter that counts every callback it receives. */
export type MockAdapter = Readonly<{
  adapter: WorkerEngineAdapter;
  calls: AdapterCall[];
  contexts: WorkerAdapterContext[];
  /** Holds `start` until released, so a test can mutate authority while work is in flight. */
  holdStart(): { release(): void };
}>;

/** Builds an adapter whose every callback records itself and answers the simplest valid value. */
export function createMockAdapter(): MockAdapter {
  const calls: AdapterCall[] = [];
  const contexts: WorkerAdapterContext[] = [];
  let gate: Promise<void> | undefined;
  const admitted: WorkerAdmission = { admitted: true };
  const adapter = {
    async start(activityRequest, _attempt, context) {
      calls.push({ method: 'start', operationId: activityRequest.operationId });
      contexts.push(context);
      await gate;
    },
    async advertise(context) {
      calls.push({ method: 'advertise' });
      contexts.push(context);
      return weftRegistrationRequest;
    },
    async admit(activityRequest, context) {
      calls.push({ method: 'admit', operationId: activityRequest.operationId });
      contexts.push(context);
      return admitted;
    },
    async heartbeat(_registrationId, _generation, context) {
      calls.push({ method: 'heartbeat' });
      contexts.push(context);
      return heartbeat;
    },
    async cancel(operationId, context) {
      calls.push({ method: 'cancel', operationId });
      contexts.push(context);
    },
    async drain(context) {
      calls.push({ method: 'drain' });
      contexts.push(context);
    },
  } satisfies WorkerEngineAdapter;
  return {
    adapter,
    calls,
    contexts,
    holdStart() {
      let release = () => {};
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { release };
    },
  };
}

/**
 * Selects a candidate and dispatches to whichever adapter belongs to the selected registration.
 * Every registration has its own adapter, so a test can assert that no other adapter was touched.
 */
export async function selectAndDispatch(
  input: Readonly<{
    request: WorkerActivityRequest;
    adapters: ReadonlyMap<string, MockAdapter>;
    readSnapshot: () => WorkerEligibilitySnapshot;
  }>,
): Promise<{ selection: WorkerSelection; result?: WorkerDispatchResult }> {
  const selection = selectWorkerCandidate(input.request, input.readSnapshot());
  if (!selection.ok) return { selection };
  const mock = input.adapters.get(selection.selected.registrationId);
  if (mock === undefined) throw new Error('No adapter for the selected registration.');
  const result = await dispatchWorkerActivity({
    adapter: mock.adapter,
    request: input.request,
    attempt,
    selected: selection.selected,
    readSnapshot: input.readSnapshot,
    signal: new AbortController().signal,
  });
  return { selection, result };
}

/** Total callbacks received by every adapter in the map. */
export function invocationCount(adapters: ReadonlyMap<string, MockAdapter>): number {
  return [...adapters.values()].reduce((total, mock) => total + mock.calls.length, 0);
}
