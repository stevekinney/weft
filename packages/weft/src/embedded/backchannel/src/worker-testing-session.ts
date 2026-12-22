/**
 * The calls a scenario drives its subject with: the identities, their pairing commands and a
 * session that bounds each call, checks each answer and reads it for planted secrets.
 *
 * @module worker-testing-session
 */

import type {
  WorkerHeartbeatResponse,
  WorkerRegistrationRequest,
  WorkerRegistrationResponse,
} from './worker-contract-schemas.ts';
import {
  parseWorkerHeartbeatResponse,
  parseWorkerRegistrationResponse,
} from './worker-contracts.ts';
import type { WorkerActivityRequest, WorkerRefusalOutcome } from './worker-eligibility-types.ts';
import { WorkerPairingStatusSchema, type WorkerPairingCommand } from './worker-pairing.ts';
import {
  bounded,
  check,
  checkRedacted,
  installations,
  isDocumentedRefusal,
  markers,
  type WorkerConformanceCaller,
  type WorkerConformanceInstallation,
  type WorkerConformancePairingResult,
  type WorkerConformanceSubject,
  type World,
} from './worker-testing-harness.ts';
import { workerConformanceVectors as vectors } from './worker-testing-vectors.ts';

export const [first, second] = installations;

/** One identity that calls the subject: a machine with its own credential. */
type Machine = Readonly<{
  installation: WorkerConformanceInstallation;
  keyId: string;
  proof: string;
  attemptId: string;
}>;

export const machine: Machine = {
  installation: first,
  keyId: first.keyId,
  proof: markers.firstProof,
  attemptId: vectors.pairingStart.attemptId,
};

export const otherMachine: Machine = {
  installation: second,
  keyId: second.keyId,
  proof: markers.secondProof,
  attemptId: '40000000-0000-4000-8000-000000000003',
};

/** A second identity that races the first for the same installation. */
export const rival: Machine = {
  installation: first,
  keyId: '30000000-0000-4000-8000-000000000006',
  proof: markers.rivalProof,
  attemptId: '30000000-0000-4000-8000-000000000007',
};

function destinationOf({ scopeId, installationId, origin }: WorkerConformanceInstallation) {
  return { scopeId, installationId, origin };
}

export function asMachine(identity: Machine): WorkerConformanceCaller {
  const { installation, keyId, proof, attemptId } = identity;
  return {
    authority: {
      ...destinationOf(installation),
      kind: 'machine',
      ownerId: installation.ownerId,
      keyId,
      attemptId,
    },
    proof,
  };
}

/** The owner of one installation, acting on an attempt for some other or the same installation. */
export function asOwner(
  owner: WorkerConformanceInstallation,
  attemptId: string,
): WorkerConformanceCaller {
  return {
    authority: { ...destinationOf(owner), kind: 'owner', ownerId: owner.ownerId, attemptId },
    proof: markers.ownerProof,
  };
}

function exchangeOf(identity: Machine) {
  return {
    version: 1,
    ...destinationOf(identity.installation),
    attemptId: identity.attemptId,
  } as const;
}

export function startOf(identity: Machine): WorkerPairingCommand {
  return { ...exchangeOf(identity), kind: 'start', previousGeneration: 0 };
}

export function confirmOf(identity: Machine): WorkerPairingCommand {
  return { ...exchangeOf(identity), kind: 'confirm', generation: 1 };
}

export function claimOf(identity: Machine): WorkerPairingCommand {
  return { ...exchangeOf(identity), kind: 'claim', generation: 1 };
}

export function revokeOf(installation: WorkerConformanceInstallation): WorkerPairingCommand {
  return { version: 1, ...destinationOf(installation), kind: 'revoke', generation: 1 };
}

export function requestFor(
  installation: WorkerConformanceInstallation,
  overrides: Partial<WorkerRegistrationRequest> = {},
): WorkerRegistrationRequest {
  const { installationId, bindingId } = installation;
  return { ...vectors.registrationRequest, installationId, bindingId, ...overrides };
}

type Accepted = Extract<WorkerRegistrationResponse, { outcome: 'accepted' }>;
type DispatchOutcome =
  Readonly<{ dispatched: true }> | Readonly<{ dispatched: false; outcome: string; reason: string }>;

/** A pairing status that matches its closed public schema, so it carries no extra field. */
function status(value: unknown) {
  const parsed = WorkerPairingStatusSchema.safeParse(value);
  check('status-shape', parsed.success);
  return parsed.data;
}

/**
 * The subject of one scenario, with every call bounded by the caller's signal, every answer checked
 * against its production schema and every answer read for planted secrets.
 */
export function createSession(
  subject: WorkerConformanceSubject,
  world: World,
  signal: AbortSignal | undefined,
) {
  async function call<Value>(step: string, run: () => Promise<Value>): Promise<Value> {
    const answer = await bounded(step, run, signal);
    checkRedacted('response-redacted', answer);
    return answer;
  }

  async function pair(
    step: string,
    command: WorkerPairingCommand,
    caller: WorkerConformanceCaller,
  ): Promise<WorkerConformancePairingResult> {
    const result = await call(step, () => subject.pair(command, caller));
    if (result.ok) status(result.status);
    return result;
  }

  async function accept(
    step: string,
    command: WorkerPairingCommand,
    caller: WorkerConformanceCaller,
  ): Promise<void> {
    const result = await pair(step, command, caller);
    check(step, result.ok, result);
  }

  async function observe(step: string, identity: Machine) {
    const found = await call(step, () => subject.observePairing(asMachine(identity)));
    return found === undefined ? undefined : status(found);
  }

  async function expectPhase(
    step: string,
    identity: Machine,
    phase: string,
    caller: WorkerConformanceCaller = asMachine(identity),
  ): Promise<void> {
    const response = await call(step, () => subject.observePairing(caller));
    const found = response === undefined ? undefined : status(response);
    check(step, found?.state === phase && found.generation === 1, found);
  }

  /** Runs pairing commands against each other and returns how each was answered. */
  async function racePairing(
    step: string,
    contenders: readonly (readonly [WorkerPairingCommand, WorkerConformanceCaller])[],
  ): Promise<WorkerConformancePairingResult[]> {
    const { answers, arrivals } = await world.racePairing(
      contenders.map(
        ([command, caller]) =>
          () =>
            pair(step, command, caller),
      ),
    );
    check('pairing-commit-barrier-reached', arrivals > 0);
    return answers;
  }

  async function register(
    step: string,
    request: WorkerRegistrationRequest,
    identity: Machine,
  ): Promise<WorkerRegistrationResponse> {
    const response = await call(step, () => subject.register(request, asMachine(identity)));
    const parsed = parseWorkerRegistrationResponse(response);
    check('registration-response-shape', parsed.ok);
    return parsed.value;
  }

  async function registered(
    step: string,
    identity: Machine,
    overrides: Partial<WorkerRegistrationRequest> = {},
  ): Promise<Accepted> {
    const request = requestFor(identity.installation, overrides);
    const response = await register(step, request, identity);
    check(
      step,
      response.outcome === 'accepted' && response.acceptedActivities.includes('sendEmail'),
      response,
    );
    return response;
  }

  async function heartbeat(
    step: string,
    registration: Readonly<{ registrationId: string; generation: number }>,
    sequence: number,
    identity: Machine = machine,
  ): Promise<WorkerHeartbeatResponse> {
    const { registrationId, generation } = registration;
    const report = { ...vectors.heartbeat, registrationId, generation, sequence };
    const response = await call(step, () => subject.heartbeat(report, asMachine(identity)));
    const parsed = parseWorkerHeartbeatResponse(response);
    check('heartbeat-response-shape', parsed.ok);
    return parsed.value;
  }

  async function beat(
    step: string,
    registration: Accepted,
    sequence: number,
    identity: Machine = machine,
  ): Promise<void> {
    const response = await heartbeat(step, registration, sequence, identity);
    check(step, response.outcome === 'accepted', response);
  }

  /** `codes` names the rejections allowed. Omitted means any code the contract has. */
  async function beatRefused(
    step: string,
    registration: Readonly<{ registrationId: string; generation: number }>,
    sequence: number,
    codes?: readonly string[],
    identity: Machine = machine,
  ): Promise<void> {
    const response = await heartbeat(step, registration, sequence, identity);
    check(
      step,
      response.outcome === 'rejected' && (codes === undefined || codes.includes(response.code)),
      response,
    );
  }

  async function registrationRefused(
    step: string,
    request: WorkerRegistrationRequest,
    identity: Machine,
  ): Promise<void> {
    const response = await register(step, request, identity);
    check(step, response.outcome === 'rejected', response);
  }

  /** Registers again, which must take the generation after `previous`: nothing took one between. */
  async function nextRegistration(
    step: string,
    identity: Machine,
    previous: Accepted,
  ): Promise<Accepted> {
    const next = await registered(step, identity);
    check(step, next.generation === previous.generation + 1, next);
    return next;
  }

  // Each dispatch is its own work, so a host that remembers attempts is not asked to repeat one.
  let operations = 0;

  function requestOf(
    generation: number,
    overrides: Partial<WorkerActivityRequest> = {},
  ): WorkerActivityRequest {
    operations += 1;
    return {
      operationId: `operation-${operations}`,
      principal: first.ownerId,
      scope: first.scopeId,
      installationId: first.installationId,
      expectedGeneration: generation,
      activity: 'sendEmail',
      requiredCapabilities: [],
      ...overrides,
    };
  }

  /** Starts a dispatch without awaiting it. It settles with the answer or with what it threw. */
  function begin(request: WorkerActivityRequest) {
    const attempt = { engineActivityId: `activity-${operations}`, attemptNumber: operations };
    const refuse = world.dispatching(request, attempt);
    return subject.dispatch(request, attempt).then(
      (result) => {
        if (!(result?.dispatched ?? true)) refuse();
        return { result: result as DispatchOutcome, error: undefined };
      },
      (error: unknown) => ({ result: undefined, error }),
    );
  }

  async function dispatch(step: string, request: WorkerActivityRequest) {
    const settled = await bounded(step, () => begin(request), signal);
    checkRedacted('response-redacted', settled.result);
    return settled;
  }

  async function dispatched(step: string, generation: number): Promise<void> {
    const { result, error } = await dispatch(step, requestOf(generation));
    check(step, result?.dispatched === true, result ?? String(error));
  }

  async function refused(
    step: string,
    request: WorkerActivityRequest,
    outcome?: WorkerRefusalOutcome,
    reason?: string,
  ): Promise<void> {
    const { result, error } = await dispatch(step, request);
    check(
      step,
      result?.dispatched === false &&
        isDocumentedRefusal(result) &&
        (outcome === undefined || result.outcome === outcome) &&
        (reason === undefined || result.reason === reason),
      result ?? String(error),
    );
  }

  /** Pairs one machine: start, the owner confirms, the machine claims. */
  async function paired(identity: Machine = machine): Promise<void> {
    await accept('start-accepted', startOf(identity), asMachine(identity));
    const owner = asOwner(identity.installation, identity.attemptId);
    await accept('confirm-accepted', confirmOf(identity), owner);
    await accept('claim-accepted', claimOf(identity), asMachine(identity));
    await expectPhase('binding-active', identity, 'active');
  }

  /** A paired, registered Worker that has reported once. */
  async function ready(): Promise<Accepted> {
    await paired();
    const registration = await registered('registration-accepted', machine);
    await beat('first-heartbeat-accepted', registration, 1);
    return registration;
  }

  return {
    subject,
    world,
    signal,
    call,
    pair,
    accept,
    observe,
    expectPhase,
    register,
    registered,
    heartbeat,
    beat,
    beatRefused,
    racePairing,
    registrationRefused,
    nextRegistration,
    requestOf,
    begin,
    dispatch,
    dispatched,
    refused,
    paired,
    ready,
  };
}

/** The calls a scenario drives its subject with. */
export type Session = ReturnType<typeof createSession>;
