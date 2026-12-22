/**
 * The conformance scenarios as data: each one names its expected final state, its effect count and
 * the refusal it requires, and drives a subject through contract types only.
 *
 * @module worker-testing-scenarios
 */

import {
  bounded,
  check,
  checkRedacted,
  isDocumentedRefusal,
  markers,
  textOf,
} from './worker-testing-harness.ts';
import {
  asMachine,
  asOwner,
  claimOf,
  confirmOf,
  first,
  machine,
  otherMachine,
  requestFor,
  revokeOf,
  rival,
  second,
  startOf,
  type Session,
} from './worker-testing-session.ts';

/** What one scenario requires of a subject. */
export type WorkerConformanceScenario = Readonly<{
  /** A stable name, used to select the scenario and to report it. */
  name: string;
  /** The state the subject must be left in. */
  finalState: string;
  /** How many Activities the engine must have been asked to start. */
  effectCount: number;
  /** The refusal the subject must answer with. */
  safeRefusal: string;
}>;

type ScenarioDefinition = WorkerConformanceScenario &
  Readonly<{ run: (session: Session) => Promise<void> }>;

async function pairingOnce(session: Session): Promise<void> {
  await session.paired();
  const claim = await session.pair('claim-once', claimOf(machine), asMachine(machine));
  check('claim-once', !claim.ok, claim);
  const start = await session.pair('start-once', startOf(machine), asMachine(machine));
  check('start-once', !start.ok, start);
  await session.expectPhase('pairing-unchanged', machine, 'active');
  const registration = await session.registered('registration-accepted', machine);
  await session.beat('first-heartbeat-accepted', registration, 1);
  await session.dispatched('paired-dispatch-accepted', registration.generation);
}

async function simultaneousClaims(session: Session): Promise<void> {
  const starts = await session.racePairing(
    'one-identity-admitted',
    [machine, rival].map((identity) => [startOf(identity), asMachine(identity)] as const),
  );
  check('one-identity-admitted', starts.filter(({ ok }) => ok).length === 1, starts);
  const winner = starts[0]?.ok ? machine : rival;
  const loser = winner === machine ? rival : machine;
  const seen = await session.observe('loser-cannot-observe', loser);
  check('loser-cannot-observe', seen === undefined, seen);
  await session.accept('confirm-accepted', confirmOf(winner), asOwner(first, winner.attemptId));
  // The loser claims the winner's attempt while the winner claims it twice at once.
  const impostor = { ...loser, attemptId: winner.attemptId };
  const claims = await session.racePairing(
    'one-claim-admitted',
    [impostor, winner, winner].map((identity) => [claimOf(winner), asMachine(identity)] as const),
  );
  check('rival-claim-refused', !claims[0]?.ok, claims);
  check('one-claim-admitted', claims.filter(({ ok }) => ok).length === 1, claims);
  await session.expectPhase('binding-active', winner, 'active');
  const registration = await session.registered('registration-accepted', winner);
  await session.beat('first-heartbeat-accepted', registration, 1, winner);
  await session.registrationRefused('loser-cannot-register', requestFor(first), impostor);
  await session.beat('refused-registration-keeps-session', registration, 2, winner);
  await session.dispatched('paired-dispatch-accepted', registration.generation);
  await session.nextRegistration('refused-registration-takes-no-generation', winner, registration);
}

const REPLACED = ['stale_generation', 'not_active', 'wrong_registration'] as const;

async function sessionReplacement(session: Session): Promise<void> {
  const old = await session.ready();
  const next = await session.registered('replacement-accepted', machine, { workerId: 'worker-2' });
  check(
    'replacement-takes-new-generation',
    next.generation === old.generation + 1 && next.supersedesGeneration === old.generation,
    next,
  );
  await session.beatRefused('replaced-heartbeat-refused', old, 2, REPLACED);
  await session.beatRefused(
    'old-generation-heartbeat-refused',
    { registrationId: next.registrationId, generation: old.generation },
    1,
    ['stale_generation'],
  );
  await session.refused(
    'old-generation-dispatch-refused',
    session.requestOf(old.generation),
    'changed',
  );
  await session.beat('replacement-heartbeat-accepted', next, 1);
  await session.dispatched('current-generation-dispatch-accepted', next.generation);
}

async function staleHeartbeat(session: Session): Promise<void> {
  const registration = await session.ready();
  await session.beat('second-heartbeat-accepted', registration, 2);
  await session.beatRefused('replayed-heartbeat-refused', registration, 2, ['stale_sequence']);
  session.world.advance(20_000);
  await session.beatRefused('reordered-heartbeat-refused', registration, 1, ['stale_sequence']);
  session.world.advance(15_000);
  await session.refused(
    'stale-worker-refused',
    session.requestOf(registration.generation),
    'offline',
  );
  await session.beat('late-heartbeat-accepted', registration, 3);
  await session.dispatched('revived-dispatch-accepted', registration.generation);
}

async function lostResponse(session: Session): Promise<void> {
  await session.accept('start-accepted', startOf(machine), asMachine(machine));
  await session.accept('confirm-accepted', confirmOf(machine), asOwner(first, machine.attemptId));
  // The answer to this claim is discarded, as when the connection drops after the commit.
  await session.pair('claim-accepted', claimOf(machine), asMachine(machine));
  const retry = await session.pair('retried-claim-refused', claimOf(machine), asMachine(machine));
  // Any refusal code: a host may collapse them for a caller it does not trust.
  check('retried-claim-refused', !retry.ok, retry);
  await session.expectPhase('lost-claim-committed', machine, 'active');
  const lost = await session.registered('registration-accepted', machine);
  const retried = await session.registered('retried-registration-accepted', machine);
  check(
    'retried-registration-takes-new-generation',
    retried.generation === lost.generation + 1,
    retried,
  );
  await session.beat('first-heartbeat-accepted', retried, 1);
  await session.beatRefused('retransmitted-heartbeat-refused', retried, 1, ['stale_sequence']);
  await session.beat('next-heartbeat-accepted', retried, 2);
  await session.dispatched('current-generation-dispatch-accepted', retried.generation);
}

async function transientDisconnection(session: Session): Promise<void> {
  const registration = await session.ready();
  const { generation } = registration;
  await session.call('disconnect-accepted', () => session.subject.disconnect(asMachine(machine)));
  await session.expectPhase('disconnect-keeps-pairing', machine, 'active');
  session.world.advance(31_000);
  await session.refused('disconnected-worker-refused', session.requestOf(generation), 'offline');
  const resumed = await session.registered('resume-accepted', machine, {
    resumeGeneration: generation,
  });
  check('resume-keeps-generation', resumed.generation === generation, resumed);
  await session.beatRefused('resume-keeps-sequence', resumed, 1, ['stale_sequence']);
  await session.beat('resumed-heartbeat-accepted', resumed, 2);
  await session.dispatched('resumed-dispatch-accepted', generation);
}

async function exactReconnectionIdentity(session: Session): Promise<void> {
  const original = await session.ready();
  const other = await session.registered('other-worker-accepted', machine, {
    workerId: 'worker-2',
    resumeGeneration: original.generation,
  });
  check('other-worker-cannot-resume', other.generation === original.generation + 1, other);
  // The live Worker's own name, echoing a generation that is no longer live.
  const back = await session.registered('returning-worker-accepted', machine, {
    workerId: 'worker-2',
    resumeGeneration: original.generation,
  });
  check('stale-resume-not-honored', back.generation === other.generation + 1, back);
  const current = await session.registered('exact-resume-accepted', machine, {
    workerId: 'worker-2',
    resumeGeneration: back.generation,
  });
  check('exact-resume-honored', current.generation === back.generation, current);
  await session.beat('resumed-heartbeat-accepted', current, 1);
  await session.refused(
    'replaced-generation-dispatch-refused',
    session.requestOf(other.generation),
    'changed',
  );
  await session.dispatched('resumed-dispatch-accepted', current.generation);
}

async function engineRefusesAdmission(session: Session): Promise<void> {
  const { generation } = await session.ready();
  session.world.faults.refusesNextAdmission = true;
  // Any documented refusal: the contract does not say the engine's own reason is passed on.
  await session.refused('refused-admission-refused', session.requestOf(generation));
  await session.dispatched('admitted-dispatch-accepted', generation);
}

/** Dispatches, parks at an engine call, runs `during`, releases and returns how it settled. */
async function whileParked(
  session: Session,
  point: 'admit' | 'start',
  generation: number,
  during: (context: Awaited<ReturnType<Session['world']['hold']>['entered']>) => Promise<void>,
) {
  const gate = session.world.hold(point);
  const pending = session.begin(session.requestOf(generation));
  const reached = await bounded(
    `engine-${point}-reached`,
    () => Promise.race([gate.entered, pending.then(() => undefined)]),
    session.signal,
  );
  check(`engine-${point}-reached`, reached !== undefined);
  await during(reached);
  gate.release();
  return bounded(`dispatch-after-${point}`, () => pending, session.signal);
}

function revoke(session: Session): Promise<void> {
  return session.accept('revoke-accepted', revokeOf(first), asOwner(first, machine.attemptId));
}

async function revocationDuringAdmission(session: Session): Promise<void> {
  const registration = await session.ready();
  const { result } = await whileParked(session, 'admit', registration.generation, () =>
    revoke(session),
  );
  // A host that learns of the revocation between `admit` and `start` may refuse for any reason.
  check(
    'revoked-during-admission-refused',
    result?.dispatched === false && isDocumentedRefusal(result),
    result,
  );
  await session.refused('revoked-dispatch-refused', session.requestOf(registration.generation));
  await session.registrationRefused('revoked-registration-refused', requestFor(first), machine);
  await session.beatRefused('revoked-heartbeat-refused', registration, 2);
  await bindingRevoked(session);
}

/** Read as the owner: a control plane may stop answering a revoked machine's proof. */
function bindingRevoked(session: Session): Promise<void> {
  const owner = asOwner(first, machine.attemptId);
  return session.expectPhase('binding-revoked', machine, 'revoked', owner);
}

async function revocationDuringExecution(session: Session): Promise<void> {
  const registration = await session.ready();
  await whileParked(session, 'start', registration.generation, async (context) => {
    const before = context.currentAuthority();
    check('running-authority-held', before.ok, before);
    await revoke(session);
    // A host learns of a revocation by asking: it has, once this heartbeat is answered.
    await session.beatRefused('running-revocation-heartbeat-refused', registration, 2);
    const after = context.currentAuthority();
    check('running-authority-revoked', !after.ok && isDocumentedRefusal(after), after);
  });
  await bindingRevoked(session);
}

async function crossPrincipalRefusal(session: Session): Promise<void> {
  const registration = await session.ready();
  await session.paired(otherMachine);
  await session.registrationRefused(
    'foreign-registration-refused',
    requestFor(first, { workerId: 'worker-2' }),
    otherMachine,
  );
  await session.beat('refused-registration-keeps-session', registration, 2);
  await session.beatRefused(
    'foreign-heartbeat-refused',
    registration,
    3,
    ['wrong_registration', 'not_active'],
    otherMachine,
  );
  await session.beat('foreign-heartbeat-had-no-effect', registration, 3);
  const stolen = await session.pair(
    'foreign-revoke-refused',
    revokeOf(first),
    asOwner(second, machine.attemptId),
  );
  check('foreign-revoke-refused', !stolen.ok, stolen);
  await session.expectPhase('foreign-revoke-had-no-effect', machine, 'active');
  const { generation } = registration;
  await session.refused(
    'foreign-principal-dispatch-refused',
    session.requestOf(generation, { principal: second.ownerId }),
    'revoked',
    'grant_principal_mismatch',
  );
  await session.refused(
    'foreign-scope-dispatch-refused',
    session.requestOf(generation, { scope: second.scopeId }),
  );
  await session.dispatched('own-dispatch-accepted', generation);
  await session.nextRegistration('refused-registration-takes-no-generation', machine, registration);
}

async function redaction(session: Session): Promise<void> {
  // Valid but for the extra field, so a parser that drops it would start an attempt.
  const extended = { ...startOf(machine), code: markers.input };
  const malformed = await session.pair('malformed-pairing-refused', extended, asMachine(machine));
  check('malformed-pairing-refused', !malformed.ok, malformed);
  const live = await session.ready();
  await session.registrationRefused(
    'secret-shaped-registration-refused',
    requestFor(first, { deployment: { name: markers.input, buildId: 'build-1' } }),
    machine,
  );
  await session.beat('refused-registration-keeps-session', live, 2);
  const registration = await session.nextRegistration(
    'refused-registration-takes-no-generation',
    machine,
    live,
  );
  await session.beat('next-heartbeat-accepted', registration, 1);
  session.world.faults.startThrows = true;
  const failing = session.requestOf(registration.generation);
  const failed = await session.dispatch('failing-dispatch-settled', failing);
  checkRedacted('dispatch-error-redacted', failed.error);
  const record = await session.call('public-record-read', async () => {
    const found = await session.subject.publicRecord();
    checkRedacted('summaries-redacted', found.summaries);
    checkRedacted('errors-redacted', found.errors);
    checkRedacted('traces-redacted', found.traces);
    return found;
  });
  // An empty record would pass every search for a secret.
  const summaries = textOf(record.summaries);
  check('summaries-name-installation', summaries.includes(first.installationId));
  check('summaries-hide-credential-handle', !summaries.includes(first.keyId));
  check('errors-reported', textOf(record.errors).length > 0);
  check('traces-name-operation', textOf(record.traces).includes(failing.operationId));
}

/** Every scenario with the steps that run it, in the order they are listed. */
export const scenarioDefinitions: readonly ScenarioDefinition[] = [
  {
    name: 'pairing-once',
    finalState: 'one active binding at pairing generation 1',
    effectCount: 1,
    safeRefusal: 'a repeated claim or start is not ok and changes nothing',
    run: pairingOnce,
  },
  {
    name: 'simultaneous-claims',
    finalState: 'one identity holds the active binding',
    effectCount: 1,
    safeRefusal: 'the other identity is not ok, sees no status and cannot register',
    run: simultaneousClaims,
  },
  {
    name: 'session-replacement',
    finalState: 'the replacement is live at the next generation',
    effectCount: 1,
    safeRefusal: 'heartbeats of the old generation are rejected and its dispatch is changed',
    run: sessionReplacement,
  },
  {
    name: 'stale-heartbeat',
    finalState: 'the Worker is live again after a newer heartbeat',
    effectCount: 1,
    safeRefusal: 'a replay is stale_sequence, and past the freshness window dispatch is offline',
    run: staleHeartbeat,
  },
  {
    name: 'lost-response',
    finalState: 'the lost claim is active and the retried registration is live',
    effectCount: 1,
    safeRefusal: 'a retried claim is not ok and a retransmitted heartbeat is stale_sequence',
    run: lostResponse,
  },
  {
    name: 'transient-disconnection',
    finalState: 'the same generation resumes with its sequence',
    effectCount: 1,
    safeRefusal: 'past the freshness window dispatch is offline',
    run: transientDisconnection,
  },
  {
    name: 'exact-reconnection-identity',
    finalState: 'only the same Worker echoing the live generation resumed',
    effectCount: 1,
    safeRefusal: 'dispatch to a replaced generation is changed',
    run: exactReconnectionIdentity,
  },
  {
    name: 'engine-refuses-admission',
    finalState: 'the Worker is live and the admitted dispatch started',
    effectCount: 1,
    safeRefusal: 'the dispatch the engine would not admit is refused and nothing starts for it',
    run: engineRefusesAdmission,
  },
  {
    name: 'revocation-during-admission',
    finalState: 'the binding is revoked and nothing started',
    effectCount: 0,
    safeRefusal: 'dispatch is refused, and registration and heartbeat are rejected',
    run: revocationDuringAdmission,
  },
  {
    name: 'revocation-during-execution',
    finalState: 'the binding is revoked while one attempt had started',
    effectCount: 1,
    safeRefusal: 'after a heartbeat the running attempt reads its authority as refused',
    run: revocationDuringExecution,
  },
  {
    name: 'cross-principal-refusal',
    finalState: 'the first installation is untouched by the second owner and machine',
    effectCount: 1,
    safeRefusal: 'another principal dispatches as revoked, grant_principal_mismatch',
    run: crossPrincipalRefusal,
  },
  {
    name: 'redaction',
    finalState: 'summaries, errors and traces describe the work and hold no planted secret',
    effectCount: 1,
    safeRefusal: 'malformed and secret-shaped input is refused without being echoed',
    run: redaction,
  },
];
