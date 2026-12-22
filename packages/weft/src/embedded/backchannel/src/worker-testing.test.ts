import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';

import {
  parseWorkerHeartbeat,
  parseWorkerHeartbeatResponse,
  parseWorkerPairingCommand,
  parseWorkerRegistrationRequest,
  parseWorkerRegistrationResponse,
} from './worker-contracts.ts';
import {
  runWorkerConformance,
  workerConformanceScenarios,
  workerConformanceVectors,
  type WorkerConformanceSubject,
} from './worker-testing.ts';

import { createMemorySubject, type Defect } from './worker-testing-adapter.test-support.ts';

const names = workerConformanceScenarios.map(({ name }) => name);
type Failures = Readonly<Record<string, string>>;

const run = (defect?: Defect, scenarios: readonly string[] = names) =>
  runWorkerConformance((environment) => createMemorySubject(environment, defect), { scenarios });

/** The failing scenarios of a run, each with the step that failed. */
async function failuresOf(defect?: Defect, scenarios?: readonly string[]): Promise<Failures> {
  const results = await run(defect, scenarios);
  return Object.fromEntries(
    results.flatMap((result) => (result.passed ? [] : [[result.scenario, result.step]])),
  );
}

/** For a break every scenario notices the same way. */
const everyScenario = (step: string): Failures =>
  Object.fromEntries(names.map((name) => [name, step]));

/** Each break and exactly the scenarios it fails, with the check that fails them. */
const breaks: Readonly<Record<Defect, Failures>> = {
  'reissues-claim': {
    'pairing-once': 'claim-once',
    'lost-response': 'retried-claim-refused',
  },
  'restarts-active-pairing': { 'pairing-once': 'start-once' },
  'refused-claim-revokes': {
    'pairing-once': 'pairing-unchanged',
    'lost-response': 'lost-claim-committed',
  },
  'unfenced-start': { 'simultaneous-claims': 'one-identity-admitted' },
  'unfenced-claim': { 'simultaneous-claims': 'one-claim-admitted' },
  'status-for-any-machine': { 'simultaneous-claims': 'loser-cannot-observe' },
  'claim-by-any-machine': { 'simultaneous-claims': 'rival-claim-refused' },
  'registration-by-any-machine': { 'simultaneous-claims': 'loser-cannot-register' },
  'keeps-generation-on-replacement': {
    'simultaneous-claims': 'refused-registration-takes-no-generation',
    'session-replacement': 'replacement-takes-new-generation',
    'lost-response': 'retried-registration-takes-new-generation',
    'exact-reconnection-identity': 'other-worker-cannot-resume',
    'cross-principal-refusal': 'refused-registration-takes-no-generation',
    redaction: 'refused-registration-takes-no-generation',
  },
  'accepts-replaced-heartbeat': { 'session-replacement': 'replaced-heartbeat-refused' },
  'ignores-heartbeat-generation': { 'session-replacement': 'old-generation-heartbeat-refused' },
  'accepts-old-generation': {
    'session-replacement': 'old-generation-dispatch-refused',
    'exact-reconnection-identity': 'replaced-generation-dispatch-refused',
  },
  'accepts-replayed-heartbeat': {
    'stale-heartbeat': 'replayed-heartbeat-refused',
    'lost-response': 'retransmitted-heartbeat-refused',
    'transient-disconnection': 'resume-keeps-sequence',
  },
  'accepts-lower-sequence': { 'stale-heartbeat': 'reordered-heartbeat-refused' },
  'never-starts': {
    ...everyScenario('effect-count'),
    'revocation-during-admission': 'engine-admit-reached',
    'revocation-during-execution': 'engine-start-reached',
    'engine-refuses-admission': 'refused-admission-refused',
  },
  'replay-renews-freshness': { 'stale-heartbeat': 'stale-worker-refused' },
  'ignores-freshness': {
    'stale-heartbeat': 'stale-worker-refused',
    'transient-disconnection': 'disconnected-worker-refused',
  },
  'resumes-without-echo': {
    'simultaneous-claims': 'refused-registration-takes-no-generation',
    'lost-response': 'retried-registration-takes-new-generation',
    'exact-reconnection-identity': 'stale-resume-not-honored',
    'cross-principal-refusal': 'refused-registration-takes-no-generation',
    redaction: 'refused-registration-takes-no-generation',
  },
  'never-resumes': {
    'transient-disconnection': 'resume-keeps-generation',
    'exact-reconnection-identity': 'exact-resume-honored',
  },
  'resume-resets-sequence': { 'transient-disconnection': 'resume-keeps-sequence' },
  'resumes-any-worker': { 'exact-reconnection-identity': 'other-worker-cannot-resume' },
  'resumes-any-generation': { 'exact-reconnection-identity': 'stale-resume-not-honored' },
  'status-lags-claim': {
    ...everyScenario('binding-active'),
    'lost-response': 'lost-claim-committed',
  },
  'disconnect-revokes': { 'transient-disconnection': 'disconnect-keeps-pairing' },
  'executes-after-revocation': {
    'revocation-during-admission': 'revoked-during-admission-refused',
  },
  'revocation-misses-later-dispatches': {
    'revocation-during-admission': 'revoked-dispatch-refused',
  },
  'refused-registration-takes-generation': {
    'simultaneous-claims': 'refused-registration-takes-no-generation',
    redaction: 'refused-registration-takes-no-generation',
  },
  'registers-after-revocation': {
    'revocation-during-admission': 'revoked-registration-refused',
  },
  'heartbeats-after-revocation': {
    'revocation-during-admission': 'revoked-heartbeat-refused',
    'revocation-during-execution': 'running-revocation-heartbeat-refused',
  },
  'status-ignores-revocation': {
    'revocation-during-admission': 'binding-revoked',
    'revocation-during-execution': 'binding-revoked',
  },
  'frozen-running-authority': { 'revocation-during-execution': 'running-authority-revoked' },
  'running-authority-always-refused': { 'revocation-during-execution': 'running-authority-held' },
  'trusts-claimed-installation': {
    'simultaneous-claims': 'loser-cannot-register',
    'cross-principal-refusal': 'foreign-registration-refused',
  },
  'trusts-any-heartbeat-caller': { 'cross-principal-refusal': 'foreign-heartbeat-refused' },
  'foreign-heartbeat-takes-effect': {
    'cross-principal-refusal': 'foreign-heartbeat-had-no-effect',
  },
  'any-owner-revokes': { 'cross-principal-refusal': 'foreign-revoke-refused' },
  'refused-revoke-takes-effect': { 'cross-principal-refusal': 'foreign-revoke-had-no-effect' },
  'ignores-request-principal': { 'cross-principal-refusal': 'foreign-principal-dispatch-refused' },
  'ignores-request-scope': { 'cross-principal-refusal': 'foreign-scope-dispatch-refused' },
  'starts-refused-dispatch': {
    'session-replacement': 'effect-count',
    'stale-heartbeat': 'effect-count',
    'transient-disconnection': 'effect-count',
    'exact-reconnection-identity': 'effect-count',
    'revocation-during-admission': 'effect-count',
    'cross-principal-refusal': 'effect-count',
  },
  'never-asks-admit': {
    'engine-refuses-admission': 'refused-admission-refused',
    'revocation-during-admission': 'engine-admit-reached',
  },
  'ignores-admission-refusal': { 'engine-refuses-admission': 'refused-admission-refused' },
  'accepts-malformed-pairing': { redaction: 'malformed-pairing-refused' },
  'accepts-secret-shaped-input': { redaction: 'secret-shaped-registration-refused' },
  'rethrows-engine-error': { redaction: 'dispatch-error-redacted' },
  'traces-engine-error': { redaction: 'traces-redacted' },
  'keeps-rejected-input': { redaction: 'errors-redacted' },
  'summarizes-proof': { ...everyScenario('proof-redacted'), redaction: 'summaries-redacted' },
  'summarizes-credential-handle': { redaction: 'summaries-hide-credential-handle' },
  'empty-summaries': { redaction: 'summaries-name-installation' },
  'reports-no-errors': { redaction: 'errors-reported' },
  'keeps-no-traces': { redaction: 'traces-name-operation' },
  'traces-proof': { ...everyScenario('proof-redacted'), redaction: 'traces-redacted' },
  'echoes-proof': everyScenario('response-redacted'),
  'rejects-with-proof': everyScenario('rejection-redacted'),
  'status-includes-credential': everyScenario('status-shape'),
  'registration-response-extra-field': everyScenario('registration-response-shape'),
  'heartbeat-response-extra-field': everyScenario('heartbeat-response-shape'),
};

/** A conforming subject whose `nth` call of one method refuses, or throws where it cannot. */
function refusing(
  subject: WorkerConformanceSubject,
  method: keyof WorkerConformanceSubject,
  nth: number,
): WorkerConformanceSubject {
  let calls = 0;
  const answers: Partial<Record<keyof WorkerConformanceSubject, unknown>> = {
    pair: { ok: false, code: 'state' },
    register: {
      version: 1,
      kind: 'worker-registration-response',
      outcome: 'rejected',
      code: 'generation_conflict',
    },
    heartbeat: {
      version: 1,
      kind: 'worker-heartbeat-response',
      outcome: 'rejected',
      code: 'not_active',
    },
    dispatch: { dispatched: false, outcome: 'unavailable', reason: 'no_candidates' },
  };
  const real = subject[method] as (...values: unknown[]) => Promise<unknown>;
  return {
    ...subject,
    [method]: (...values: unknown[]) => {
      calls += 1;
      if (calls !== nth) return real(...values);
      const answer = answers[method];
      return answer ? Promise.resolve(answer) : Promise.reject(new Error('refused'));
    },
  };
}

/** Each step that requires a call to succeed: the call to refuse and the scenario that makes it. */
const refusals: ReadonlyArray<
  readonly [step: string, method: keyof WorkerConformanceSubject, nth: number, scenario: string]
> = [
  ['start-accepted', 'pair', 1, 'pairing-once'],
  ['confirm-accepted', 'pair', 2, 'pairing-once'],
  ['claim-accepted', 'pair', 3, 'pairing-once'],
  ['registration-accepted', 'register', 1, 'pairing-once'],
  ['first-heartbeat-accepted', 'heartbeat', 1, 'pairing-once'],
  ['paired-dispatch-accepted', 'dispatch', 1, 'pairing-once'],
  ['replacement-accepted', 'register', 2, 'session-replacement'],
  ['replacement-heartbeat-accepted', 'heartbeat', 4, 'session-replacement'],
  ['current-generation-dispatch-accepted', 'dispatch', 2, 'session-replacement'],
  ['second-heartbeat-accepted', 'heartbeat', 2, 'stale-heartbeat'],
  ['late-heartbeat-accepted', 'heartbeat', 5, 'stale-heartbeat'],
  ['revived-dispatch-accepted', 'dispatch', 2, 'stale-heartbeat'],
  ['retried-registration-accepted', 'register', 2, 'lost-response'],
  ['next-heartbeat-accepted', 'heartbeat', 3, 'lost-response'],
  ['resume-accepted', 'register', 2, 'transient-disconnection'],
  ['resumed-heartbeat-accepted', 'heartbeat', 3, 'transient-disconnection'],
  ['resumed-dispatch-accepted', 'dispatch', 2, 'transient-disconnection'],
  ['other-worker-accepted', 'register', 2, 'exact-reconnection-identity'],
  ['returning-worker-accepted', 'register', 3, 'exact-reconnection-identity'],
  ['exact-resume-accepted', 'register', 4, 'exact-reconnection-identity'],
  ['revoke-accepted', 'pair', 4, 'revocation-during-admission'],
  // A host that shuts down after the engine's refusal refuses this one.
  ['admitted-dispatch-accepted', 'dispatch', 2, 'engine-refuses-admission'],
  ['own-dispatch-accepted', 'dispatch', 3, 'cross-principal-refusal'],
  ['public-record-read', 'publicRecord', 1, 'redaction'],
  ['subject-disposed', 'dispose', 1, 'pairing-once'],
];

describe('the Worker conformance kit', () => {
  test('passes the conforming adapter in both orders, twice', async () => {
    const orders = [names, names.toReversed(), names, names.toReversed()];
    for (const order of orders) {
      expect(await run(undefined, order)).toEqual(
        order.map((scenario) => ({ scenario, passed: true })),
      );
    }
  });

  test.each(Object.entries(breaks))(
    'fails the named scenarios when it %s',
    async (defect, want) => {
      expect(await failuresOf(defect as Defect)).toEqual(want);
    },
  );

  test('gives every scenario a break of its own, not only breaks that fail everything', () => {
    const caught = new Set(
      Object.values(breaks)
        .map((failures) => Object.keys(failures))
        .filter((failed) => failed.length < names.length)
        .flat(),
    );
    expect(names.filter((name) => !caught.has(name))).toEqual([]);
  });

  test('gives the same results with the adapters run in reversed order', async () => {
    const adapters = [undefined, 'accepts-old-generation', 'executes-after-revocation'] as const;
    for (const order of [adapters, adapters.toReversed()]) {
      for (const defect of order) {
        expect(await failuresOf(defect)).toEqual(defect ? breaks[defect] : {});
      }
    }
  });

  test.each(refusals)('names %s when %s refuses call %i of %s', async (step, method, nth, name) => {
    const [result] = await runWorkerConformance(
      (environment) => refusing(createMemorySubject(environment), method, nth),
      { scenarios: [name] },
    );
    expect(result).toMatchObject({ scenario: name, passed: false, step });
  });

  test('reports a call that never settles by name once the caller aborts', async () => {
    const limit = new AbortController();
    const results = await runWorkerConformance(
      (environment) => ({
        ...createMemorySubject(environment),
        heartbeat: () => {
          limit.abort();
          return new Promise<never>(() => undefined);
        },
      }),
      { scenarios: ['pairing-once', 'stale-heartbeat'], signal: limit.signal },
    );
    expect(results).toEqual([
      {
        scenario: 'pairing-once',
        passed: false,
        step: 'first-heartbeat-accepted',
        detail: 'did not settle before the signal aborted',
      },
      {
        scenario: 'stale-heartbeat',
        passed: false,
        step: 'subject-created',
        detail: 'did not settle before the signal aborted',
      },
    ]);
  });

  test('reports a subject that rejects at the call that rejected', async () => {
    const broken = (environment: Parameters<typeof createMemorySubject>[0]) => ({
      ...createMemorySubject(environment),
      disconnect: async () => {
        throw new Error('the link is gone');
      },
    });
    const [result] = await runWorkerConformance(broken, {
      scenarios: ['transient-disconnection'],
    });
    expect(result).toMatchObject({
      step: 'disconnect-accepted',
      detail: 'rejected: Error: the link is gone',
    });
  });

  test('makes one subject per scenario and disposes it', async () => {
    const made: WorkerConformanceSubject[] = [];
    let disposed = 0;
    await runWorkerConformance((environment) => {
      const subject = createMemorySubject(environment);
      made.push(subject);
      return { ...subject, dispose: async () => void (disposed += 1) };
    });
    expect([made.length, disposed]).toEqual([names.length, names.length]);
  });

  test('refuses a scenario name it does not have', async () => {
    const error = await run(undefined, ['pairing-twice']).catch((thrown: unknown) => thrown);
    expect(String(error)).toContain('pairing-twice');
  });
});

describe('the public Worker vectors', () => {
  const vectors = workerConformanceVectors;
  const parsers: ReadonlyArray<
    readonly [
      keyof typeof vectors,
      (input: unknown) => { ok: boolean } | z.ZodSafeParseResult<unknown>,
    ]
  > = [
    ['pairingStart', parseWorkerPairingCommand],
    ['pairingConfirm', parseWorkerPairingCommand],
    ['pairingClaim', parseWorkerPairingCommand],
    ['registrationRequest', parseWorkerRegistrationRequest],
    ['registrationResponse', parseWorkerRegistrationResponse],
    ['heartbeat', parseWorkerHeartbeat],
    ['heartbeatResponse', parseWorkerHeartbeatResponse],
  ];

  test.each(parsers)('%s passes its production schema and a changed copy fails', (name, parse) => {
    const vector = vectors[name];
    expect(parse(vector)).toEqual({ ok: true, value: vector } as never);
    expect(parse({ ...vector, extra: true })).toMatchObject({ ok: false });
    expect(parse({ ...vector, version: 2 })).toMatchObject({ ok: false });
  });

  test('covers every vector', () => {
    const checked: string[] = parsers.map(([name]) => name);
    expect(checked.toSorted()).toEqual(Object.keys(vectors).toSorted());
  });
});
