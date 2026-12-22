/**
 * What the conformance scenarios run against: the interface a consumer implements, the two
 * installations, the fake clock, the engine adapter that records effects and the checks. It uses no
 * test runner, no Node or Bun API and no engine.
 *
 * @module worker-testing-harness
 */

import type {
  WorkerHeartbeat,
  WorkerHeartbeatResponse,
  WorkerRegistrationRequest,
  WorkerRegistrationResponse,
} from './worker-contract-schemas.ts';
import type {
  WorkerActivityAttempt,
  WorkerActivityRequest,
  WorkerRefusalOutcome,
  WorkerRefusalReason,
} from './worker-eligibility-types.ts';
import type {
  WorkerAdapterContext,
  WorkerDispatchResult,
  WorkerEngineAdapter,
} from './worker-engine-adapter.ts';
import type {
  WorkerPairingAuthority,
  WorkerPairingCommand,
  WorkerPairingStatus,
} from './worker-pairing.ts';
import { workerConformanceVectors } from './worker-testing-vectors.ts';

/** One installation the kit expects the subject to serve. Its owner is also its principal. */
export type WorkerConformanceInstallation = Readonly<{
  /** The control plane's origin. */
  origin: string;
  /** The scope the installation lives in. */
  scopeId: string;
  /** The installation. */
  installationId: string;
  /** The binding the control plane assigned; a registration must echo it. */
  bindingId: string;
  /** The owner, and the only principal the subject may dispatch this installation's work for. */
  ownerId: string;
  /** The public handle of the installation's machine credential. */
  keyId: string;
}>;

/**
 * Who is calling: the facts a host has already verified, and the private material it verified them
 * with. A subject must keep `proof` out of every response, summary, error and trace.
 */
export type WorkerConformanceCaller = Readonly<{
  /** The verified facts, as `applyWorkerPairing` takes them. */
  authority: WorkerPairingAuthority;
  /** A made-up secret, distinct for each identity, that must never be echoed. */
  proof: string;
}>;

/** What a pairing command answers, as `applyWorkerPairing` does. */
export type WorkerConformancePairingResult =
  | Readonly<{
      /** The transition was committed. */
      ok: true;
      /** The committed public phase. */
      status: WorkerPairingStatus;
    }>
  | Readonly<{
      /** The command was refused and changed nothing. */
      ok: false;
      /** A closed refusal code, such as `denied`, `state` or `invalid`. */
      code: string;
    }>;

/** Everything the subject shows outside itself. The kit reads all of it for leaked secrets. */
export type WorkerConformancePublicRecord = Readonly<{
  /** Public summaries, such as a list of installations and Workers. Must name each installation. */
  summaries: unknown;
  /** Errors reported so far. Must hold something once a call has been refused. */
  errors: unknown;
  /** Activity traces. Must name the operation of each dispatched request. */
  traces: unknown;
}>;

/** What the kit gives a subject. Each scenario gets a fresh one. */
export type WorkerConformanceEnvironment = Readonly<{
  /** The only clock a subject may read, in epoch milliseconds. It moves when a scenario moves it. */
  now: () => number;
  /**
   * The two installations to provision. Each owner may run `sendEmail` in its own scope, and
   * local permission is enabled for both.
   */
  installations: readonly [WorkerConformanceInstallation, WorkerConformanceInstallation];
  /** The heartbeat policy to assign to every registration. */
  heartbeatPolicy: Readonly<{
    /** How often a Worker reports. */
    intervalMilliseconds: number;
    /** How old a heartbeat may be before the Worker is offline. */
    freshnessMilliseconds: number;
  }>;
  /**
   * The engine of one installation. A dispatch asks its `admit`, reads authority again once that
   * answers and only then calls its `start`. Every `start` is counted as an effect, and must carry
   * the request and attempt of a dispatch for that installation.
   */
  adapterFor: (installationId: string) => WorkerEngineAdapter;
  /**
   * Await this between reading a pairing record and the conditional write that depends on it. It
   * returns at once unless a scenario is racing pairing commands, and then holds each one until
   * all of them have got this far or answered. A host that serializes them with a lock awaits it
   * before taking the lock.
   */
  beforePairingCommit: () => Promise<void>;
}>;

/**
 * What a consumer implements: its host and control plane behind the calls the scenarios make.
 * Every method answers with contract types.
 */
export type WorkerConformanceSubject = Readonly<{
  /** Applies one pairing command for the verified caller. It parses the command itself. */
  pair: (
    command: WorkerPairingCommand,
    caller: WorkerConformanceCaller,
  ) => Promise<WorkerConformancePairingResult>;
  /** An authenticated status read, or `undefined` for a caller that may not see the pairing. */
  observePairing: (caller: WorkerConformanceCaller) => Promise<WorkerPairingStatus | undefined>;
  /** Registers the Worker that the caller's machine runs. It parses the request itself. */
  register: (
    request: WorkerRegistrationRequest,
    caller: WorkerConformanceCaller,
  ) => Promise<WorkerRegistrationResponse>;
  /** Applies one heartbeat from the caller's machine. */
  heartbeat: (
    report: WorkerHeartbeat,
    caller: WorkerConformanceCaller,
  ) => Promise<WorkerHeartbeatResponse>;
  /** The caller's connection dropped. This is not a revocation. */
  disconnect: (caller: WorkerConformanceCaller) => Promise<void>;
  /** Selects the Worker, asks its engine to admit, re-reads authority and starts the attempt. */
  dispatch: (
    request: WorkerActivityRequest,
    attempt: WorkerActivityAttempt,
  ) => Promise<WorkerDispatchResult>;
  /** Everything the subject shows outside itself. */
  publicRecord: () => Promise<WorkerConformancePublicRecord>;
  /** Releases whatever the subject holds. */
  dispose: () => Promise<void>;
}>;

/** A check that did not hold. `step` names it and `detail` holds no secret. */
export class ConformanceFailure extends Error {
  readonly step: string;
  readonly detail: string;

  constructor(step: string, detail: string) {
    super(`${step}: ${detail}`);
    this.step = step;
    this.detail = detail;
  }
}

const ORIGIN = workerConformanceVectors.pairingStart.origin;

/** The two installations every scenario provisions. */
export const installations = [
  {
    origin: ORIGIN,
    scopeId: workerConformanceVectors.pairingStart.scopeId,
    installationId: workerConformanceVectors.pairingStart.installationId,
    bindingId: workerConformanceVectors.registrationRequest.bindingId,
    ownerId: '30000000-0000-4000-8000-000000000004',
    keyId: '30000000-0000-4000-8000-000000000005',
  },
  {
    origin: ORIGIN,
    scopeId: '40000000-0000-4000-8000-000000000001',
    installationId: '40000000-0000-4000-8000-000000000002',
    bindingId: 'binding-2',
    ownerId: '40000000-0000-4000-8000-000000000004',
    keyId: '40000000-0000-4000-8000-000000000005',
  },
] as const satisfies readonly WorkerConformanceInstallation[];

/** Every secret the kit plants. None may appear in anything a subject shows. */
export const markers = {
  firstProof: 'sk-conformance-first-machine-proof',
  secondProof: 'sk-conformance-second-machine-proof',
  rivalProof: 'sk-conformance-rival-machine-proof',
  ownerProof: 'sk-conformance-owner-session-proof',
  adapterError: 'sk-conformance-engine-error-secret',
  input: 'sk-conformance-rejected-input-secret',
} as const;

/** The outcome each refusal reason belongs to, as the contract's table pairs them. */
const outcomeOfReason = {
  grant_revoked: 'revoked',
  grant_principal_mismatch: 'revoked',
  grant_scope_mismatch: 'revoked',
  grant_activity_missing: 'revoked',
  grant_capability_missing: 'revoked',
  grant_connection_missing: 'revoked',
  grant_billing_missing: 'revoked',
  connection_revoked: 'revoked',
  local_permission_disabled: 'revoked',
  scope_changed: 'changed',
  installation_changed: 'changed',
  generation_changed: 'changed',
  connection_revision_changed: 'changed',
  registration_missing: 'changed',
  heartbeat_stale: 'offline',
  connection_offline: 'offline',
  no_capacity: 'capacity-limited',
  connection_exhausted: 'capacity-limited',
  unsafe_request: 'unavailable',
  unknown_feature: 'unavailable',
  connection_unknown: 'unavailable',
  worker_not_active: 'unavailable',
  worker_draining: 'unavailable',
  activity_not_accepted: 'unavailable',
  runtime_unsupported: 'unavailable',
  capability_unavailable: 'unavailable',
  connection_not_verified: 'unavailable',
  no_candidates: 'unavailable',
} as const satisfies Record<WorkerRefusalReason, WorkerRefusalOutcome>;

/** Whether a value is an outcome and reason the contract allows together. */
export function isDocumentedRefusal(value: object): boolean {
  const { outcome, reason } = value as { outcome?: unknown; reason?: unknown };
  return (
    typeof reason === 'string' &&
    Object.hasOwn(outcomeOfReason, reason) &&
    outcomeOfReason[reason as WorkerRefusalReason] === outcome
  );
}

/** Reads every string a value holds, including what serializing it would print. */
export function textOf(value: unknown, seen = new Set<unknown>()): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'symbol') return String(value);
  if (typeof value !== 'object' || value === null || seen.has(value)) return '';
  seen.add(value);
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  return objectText(value, seen);
}

/** What `toJSON` prints, a collection's members and the object's own properties. */
function objectText(value: object, seen: Set<unknown>): string {
  const parts: string[] = [];
  // A URL, a date or a class that hides its fields.
  const toJSON: unknown = Reflect.get(value, 'toJSON');
  if (typeof toJSON === 'function') parts.push(textOf(toJSON.call(value), seen));
  // A Map, a Set or Headers.
  if (Symbol.iterator in value && !Array.isArray(value)) {
    parts.push(textOf([...(value as Iterable<unknown>)], seen));
  }
  const own = Object.getOwnPropertyNames(value);
  // An array's `length` would make an empty list read as text.
  const keys = Array.isArray(value) ? own.filter((key) => key !== 'length') : own;
  parts.push(...keys.flatMap((key) => [key, textOf(Reflect.get(value, key), seen)]));
  return parts.filter(Boolean).join('\n');
}

/** Removes planted secrets from a failure detail. */
export function withoutMarkers(text: string): string {
  return Object.values(markers).reduce((rest, marker) => rest.replaceAll(marker, '[secret]'), text);
}

/** Fails the scenario at `step` unless the condition holds. */
export function check(step: string, condition: boolean, got?: unknown): asserts condition {
  if (condition) return;
  const detail = got === undefined ? 'did not hold' : `got ${JSON.stringify(got)}`;
  throw new ConformanceFailure(step, withoutMarkers(detail));
}

/** Fails at `step` if a planted secret appears anywhere in the value. */
export function checkRedacted(step: string, value: unknown): void {
  const text = textOf(value);
  const leaked = Object.entries(markers).filter(([, marker]) => text.includes(marker));
  if (leaked.length === 0) return;
  const names = leaked.map(([name]) => name).join(', ');
  throw new ConformanceFailure(step, `holds the planted secret ${names}`);
}

/** A pause that a scenario releases. `entered` settles when the engine reaches it. */
export type Gate = Readonly<{
  entered: Promise<WorkerAdapterContext>;
  release: () => void;
  pause: (context: WorkerAdapterContext) => Promise<void>;
}>;

function createGate(): Gate {
  const entered = Promise.withResolvers<WorkerAdapterContext>();
  const released = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: () => released.resolve(),
    pause: (context) => {
      entered.resolve(context);
      return released.promise;
    },
  };
}

/** One piece of work, as an installation's engine is given it, in a form that compares by value. */
function workOf(
  installationId: string,
  request: WorkerActivityRequest,
  attempt: WorkerActivityAttempt,
): string {
  return JSON.stringify([installationId, request, attempt], (_, entry: unknown) =>
    typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).toSorted(([a], [b]) => (a < b ? -1 : 1)))
      : entry,
  );
}

/** The clock, the engines, the effects and the pairing race of one scenario. */
export function createWorld() {
  let now = workerConformanceVectors.registrationResponse.registeredAt;
  const gates = new Map<'admit' | 'start', Gate>();
  const held: Readonly<{ release: () => void }>[] = [];
  const started: string[] = [];
  /** The work of every dispatch, and whether its answer refused it. */
  const dispatched = new Map<string, boolean>();
  const faults = { startThrows: false, refusesNextAdmission: false };
  let arrive: (() => Promise<void>) | undefined;

  async function reach(point: 'admit' | 'start', context: WorkerAdapterContext): Promise<void> {
    const gate = gates.get(point);
    if (!gate) return;
    gates.delete(point);
    await gate.pause(context);
  }

  const engineOf = (installationId: string): WorkerEngineAdapter => ({
    start: async (request, attempt, context) => {
      started.push(workOf(installationId, request, attempt));
      await reach('start', context);
      if (faults.startThrows) throw new Error(markers.adapterError);
    },
    advertise: async () => workerConformanceVectors.registrationRequest,
    admit: async (_request, context) => {
      await reach('admit', context);
      if (!faults.refusesNextAdmission) return { admitted: true };
      faults.refusesNextAdmission = false;
      return { admitted: false, outcome: 'capacity-limited', reason: 'no_capacity' };
    },
    heartbeat: async (registrationId, generation) => ({
      ...workerConformanceVectors.heartbeat,
      registrationId,
      generation,
    }),
    cancel: async () => undefined,
    drain: async () => undefined,
  });

  const environment: WorkerConformanceEnvironment = {
    now: () => now,
    installations,
    heartbeatPolicy: workerConformanceVectors.registrationResponse.heartbeat,
    adapterFor: engineOf,
    beforePairingCommit: async () => arrive?.(),
  };

  return {
    environment,
    faults,
    advance(milliseconds: number): void {
      now += milliseconds;
    },
    /** How many times an engine was asked to start. */
    starts: (): number => started.length,
    /**
     * Records a dispatch, which is the only work an engine may then be asked to start. The returned
     * function records that its answer refused it, so that it may not have been started at all.
     */
    dispatching(request: WorkerActivityRequest, attempt: WorkerActivityAttempt): () => void {
      const work = workOf(request.installationId, request, attempt);
      dispatched.set(work, false);
      return () => dispatched.set(work, true);
    },
    /** Whether every start was of a dispatch that was not refused, for its own installation. */
    startedOnlyDispatched: (): boolean => started.every((work) => dispatched.get(work) === false),
    /**
     * Makes pairing calls race: each is held before its write until all of them have got there or
     * answered. `arrivals` counts the calls that got there.
     */
    async racePairing<Value>(calls: readonly (() => Promise<Value>)[]) {
      const released = Promise.withResolvers<void>();
      const release = () => {
        arrive = undefined;
        released.resolve();
      };
      held.push({ release });
      let waiting = calls.length;
      let arrivals = 0;
      const count = () => {
        waiting -= 1;
        if (waiting === 0) release();
      };
      arrive = () => {
        arrivals += 1;
        count();
        return released.promise;
      };
      const answers = await Promise.all(calls.map((call) => call().finally(count)));
      return { answers, arrivals };
    },
    /** Parks the next engine call of this kind until released. */
    hold(point: 'admit' | 'start'): Gate {
      const gate = createGate();
      gates.set(point, gate);
      held.push(gate);
      return gate;
    },
    /** Releases every gate, so a failed scenario leaves nothing parked. */
    releaseAll(): void {
      for (const gate of held) gate.release();
    },
  };
}

/** The clock, engines and effect count a scenario drives. */
export type World = ReturnType<typeof createWorld>;

/**
 * Settles with the call, or fails when the caller's signal aborts first. The kit keeps no deadline
 * of its own, so a consumer that wants a hang reported passes a signal that it aborts.
 */
export async function bounded<Value>(
  step: string,
  call: () => Promise<Value>,
  signal: AbortSignal | undefined,
): Promise<Value> {
  const aborted = new ConformanceFailure(step, 'did not settle before the signal aborted');
  if (signal?.aborted) throw aborted;
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(aborted);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([call(), stopped.promise]);
  } catch (error) {
    if (error instanceof ConformanceFailure) throw error;
    checkRedacted('rejection-redacted', error);
    throw new ConformanceFailure(step, `rejected: ${String(error)}`);
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}
