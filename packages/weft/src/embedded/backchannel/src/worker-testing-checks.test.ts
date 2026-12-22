/** A subject that answers one thing wrongly, for each check no break of the fixture reaches. */

import { describe, expect, test } from 'bun:test';

import {
  runWorkerConformance,
  type WorkerConformanceEnvironment,
  type WorkerConformanceSubject,
} from './worker-testing.ts';

import { createMemorySubject } from './worker-testing-adapter.test-support.ts';

type Make = (environment: WorkerConformanceEnvironment) => WorkerConformanceSubject;
type Subject = WorkerConformanceSubject;

const changing =
  (change: (subject: Subject, proof: () => string) => Partial<Subject>): Make =>
  (environment) => {
    const subject = createMemorySubject(environment);
    let proof = '';
    const capturing: Subject = {
      ...subject,
      pair: (command, caller) => {
        proof = caller.proof;
        return subject.pair(command, caller);
      },
    };
    return { ...capturing, ...change(capturing, () => proof) };
  };

/** Every refused dispatch answered with another refusal. */
const refusingAs = (refusal: object): Make =>
  changing((subject) => ({
    dispatch: async (request, attempt) => {
      const result = await subject.dispatch(request, attempt);
      return result.dispatched ? result : { ...result, ...refusal };
    },
  }));

/** Every rejected heartbeat answered with one code. */
const rejectingWithOneCode = changing((subject) => ({
  heartbeat: async (report, caller) => {
    const answer = await subject.heartbeat(report, caller);
    return answer.outcome === 'accepted' ? answer : { ...answer, code: 'not_active' };
  },
}));

const registering = (
  change: (
    answer: Extract<Awaited<ReturnType<Subject['register']>>, { outcome: 'accepted' }>,
  ) => object,
): Make =>
  changing((subject) => ({
    register: async (request, caller) => {
      const answer = await subject.register(request, caller);
      return answer.outcome === 'accepted' ? { ...answer, ...change(answer) } : answer;
    },
  }));

const cases: ReadonlyArray<readonly [string, string, string, Make]> = [
  [
    'refuses with a reason the contract lacks',
    'stale-heartbeat',
    'stale-worker-refused',
    refusingAs({ reason: 'made_up' }),
  ],
  [
    'refuses with no outcome and a reason the contract lacks',
    'revocation-during-admission',
    'revoked-during-admission-refused',
    refusingAs({ outcome: undefined, reason: 'made_up' }),
  ],
  [
    'pairs a reason with another outcome',
    'stale-heartbeat',
    'stale-worker-refused',
    refusingAs({ reason: 'grant_revoked' }),
  ],
  [
    'refuses a replaced generation with another outcome',
    'session-replacement',
    'old-generation-dispatch-refused',
    refusingAs({ outcome: 'unavailable', reason: 'worker_not_active' }),
  ],
  [
    'refuses another principal for another reason',
    'cross-principal-refusal',
    'foreign-principal-dispatch-refused',
    refusingAs({ outcome: 'revoked', reason: 'grant_revoked' }),
  ],
  [
    'rejects every heartbeat with one code',
    'stale-heartbeat',
    'replayed-heartbeat-refused',
    rejectingWithOneCode,
  ],
  [
    'accepts no Activity',
    'pairing-once',
    'registration-accepted',
    registering(() => ({ acceptedActivities: [] })),
  ],
  [
    'omits the superseded generation',
    'session-replacement',
    'replacement-takes-new-generation',
    changing((subject) => ({
      register: async (request, caller) => {
        const answer = await subject.register(request, caller);
        if (answer.outcome !== 'accepted') return answer;
        const { supersedesGeneration: _omitted, ...rest } = answer;
        return rest;
      },
    })),
  ],
  [
    'skips a generation',
    'session-replacement',
    'replacement-takes-new-generation',
    registering(({ generation }) => (generation === 2 ? { generation: 3 } : {})),
  ],
  [
    'shows another pairing generation',
    'pairing-once',
    'binding-active',
    changing((subject) => ({
      observePairing: async (caller) => {
        const status = await subject.observePairing(caller);
        return status && { ...status, generation: 2 };
      },
    })),
  ],
  [
    'echoes a proof in a dispatch answer',
    'pairing-once',
    'response-redacted',
    changing((subject, proof) => ({
      dispatch: async (request, attempt) => ({
        ...(await subject.dispatch(request, attempt)),
        note: proof(),
      }),
    })),
  ],
  [
    'never waits before a pairing write',
    'simultaneous-claims',
    'pairing-commit-barrier-reached',
    (environment) =>
      createMemorySubject({ ...environment, beforePairingCommit: async () => undefined }),
  ],
  [
    'reads running authority with a reason the contract lacks',
    'revocation-during-execution',
    'running-authority-revoked',
    (environment) =>
      createMemorySubject({
        ...environment,
        adapterFor: (installationId) => {
          const adapter = environment.adapterFor(installationId);
          return {
            ...adapter,
            start: (request, attempt, context) =>
              adapter.start(request, attempt, {
                signal: context.signal,
                currentAuthority: () => {
                  const authority = context.currentAuthority();
                  return authority.ok
                    ? authority
                    : ({ ...authority, reason: 'made_up' } as unknown as typeof authority);
                },
              }),
          };
        },
      }),
  ],
];

describe('a subject that answers wrongly', () => {
  test.each(cases)('fails when it %s', async (_, scenario, step, make) => {
    const results = await runWorkerConformance(make, { scenarios: [scenario] });
    expect(results).toMatchObject([{ scenario, passed: false, step }]);
  });

  test('keeps a proof out of the detail when a dispatch rejects with it', async () => {
    const make = changing((_, proof) => ({
      dispatch: () => Promise.reject(new Error(`cannot dispatch with ${proof()}`)),
    }));
    const [result] = await runWorkerConformance(make, { scenarios: ['pairing-once'] });
    expect(result).toMatchObject({
      step: 'paired-dispatch-accepted',
      detail: 'got "Error: cannot dispatch with [secret]"',
    });
  });

  test('releases what it parked when a scenario fails', async () => {
    const returned = Promise.withResolvers<void>();
    const results = await runWorkerConformance(
      (environment) => {
        const subject = createMemorySubject(
          {
            ...environment,
            adapterFor: (installationId) => {
              const adapter = environment.adapterFor(installationId);
              return {
                ...adapter,
                start: async (...values) => {
                  await adapter.start(...values);
                  returned.resolve();
                },
              };
            },
          },
          'frozen-running-authority',
        );
        return subject;
      },
      { scenarios: ['revocation-during-execution'] },
    );
    expect(results).toMatchObject([{ step: 'running-authority-revoked' }]);
    await returned.promise;
  });
});
