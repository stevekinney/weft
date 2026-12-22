import { describe, expect, test } from 'bun:test';

import type { WorkerAdapterContext, WorkerEngineAdapter } from './worker-contracts.ts';
import {
  runWorkerConformance,
  type WorkerConformanceEnvironment,
  type WorkerConformanceSubject,
} from './worker-testing.ts';

import { createMemorySubject } from './worker-testing-adapter.test-support.ts';

const context: WorkerAdapterContext = {
  signal: new AbortController().signal,
  currentAuthority: () => ({ ok: true }),
};

/** A conforming subject that queues each refused dispatch and starts it in a later call. */
function startsLater(
  environment: WorkerConformanceEnvironment,
  when: 'publicRecord' | 'dispose',
): WorkerConformanceSubject {
  const subject = createMemorySubject(environment);
  const queued: (() => Promise<void>)[] = [];
  const flush = async () => {
    for (const start of queued.splice(0)) await start();
  };
  return {
    ...subject,
    dispatch: async (request, attempt) => {
      const result = await subject.dispatch(request, attempt);
      if (!result.dispatched) {
        queued.push(() =>
          environment.adapterFor(request.installationId).start(request, attempt, context),
        );
      }
      return result;
    },
    publicRecord: async () => {
      if (when === 'publicRecord') await flush();
      return subject.publicRecord();
    },
    dispose: async () => {
      if (when === 'dispose') await flush();
    },
  };
}

describe('work started after its refusal', () => {
  test.each([
    ['publicRecord', 'effect-count-after-record'],
    ['dispose', 'effect-count-after-disposal'],
  ] as const)('is counted when %s starts it', async (when, step) => {
    const [result] = await runWorkerConformance((environment) => startsLater(environment, when), {
      scenarios: ['revocation-during-admission'],
    });
    expect(result).toMatchObject({ passed: false, step });
  });
});

type Failures = Readonly<Record<string, string>>;
type Make = (environment: WorkerConformanceEnvironment) => WorkerConformanceSubject;

/** The failing scenarios of a run, each with the step that failed. */
async function failuresOf(make: Make): Promise<Failures> {
  const results = await runWorkerConformance(make);
  return Object.fromEntries(
    results.flatMap((result) => (result.passed ? [] : [[result.scenario, result.step]])),
  );
}

/** For a break that each scenario reaching it notices at the same step. */
const at = (step: string, scenarios: readonly string[]): Failures =>
  Object.fromEntries(scenarios.map((scenario) => [scenario, step]));

const dispatching = [
  'pairing-once',
  'simultaneous-claims',
  'session-replacement',
  'stale-heartbeat',
  'lost-response',
  'transient-disconnection',
  'exact-reconnection-identity',
  'engine-refuses-admission',
  'revocation-during-execution',
  'cross-principal-refusal',
  'redaction',
];

/** A conforming subject whose engine start is given something other than what was dispatched. */
const starting =
  (
    change: (
      ...values: Parameters<WorkerEngineAdapter['start']>
    ) => Parameters<WorkerEngineAdapter['start']>,
  ): Make =>
  (environment) =>
    createMemorySubject({
      ...environment,
      adapterFor: (installationId) => {
        const adapter = environment.adapterFor(installationId);
        return { ...adapter, start: (...values) => adapter.start(...change(...values)) };
      },
    });

describe('an engine that is given other work', () => {
  const changes: ReadonlyArray<readonly [string, Make]> = [
    [
      'the other installation',
      (environment) =>
        createMemorySubject({
          ...environment,
          adapterFor: (installationId) =>
            environment.adapterFor(
              environment.installations.find((entry) => entry.installationId !== installationId)!
                .installationId,
            ),
        }),
    ],
    ['another principal', starting((r, a, c) => [{ ...r, principal: 'someone-else' }, a, c])],
    ['another scope', starting((r, a, c) => [{ ...r, scope: 'elsewhere' }, a, c])],
    ['another operation', starting((r, a, c) => [{ ...r, operationId: 'other' }, a, c])],
    ['another activity', starting((r, a, c) => [{ ...r, activity: 'deleteAll' }, a, c])],
    ['another generation', starting((r, a, c) => [{ ...r, expectedGeneration: 99 }, a, c])],
    ['another engine attempt', starting((r, a, c) => [r, { ...a, engineActivityId: 'x' }, c])],
    ['another attempt number', starting((r, a, c) => [r, { ...a, attemptNumber: 99 }, c])],
  ];

  test.each(changes)('fails a subject that starts it for %s', async (_, make) => {
    expect(await failuresOf(make)).toEqual(at('started-work-matches-dispatch', dispatching));
  });

  test('fails a subject that starts a refused dispatch in place of an accepted one', async () => {
    let refused: Parameters<WorkerEngineAdapter['start']> | undefined;
    const make: Make = (environment) => {
      const subject = createMemorySubject({
        ...environment,
        adapterFor: (installationId) => {
          const adapter = environment.adapterFor(installationId);
          return {
            ...adapter,
            start: (request, attempt, engine) =>
              adapter.start(refused?.[0] ?? request, refused?.[1] ?? attempt, engine),
          };
        },
      });
      return {
        ...subject,
        dispatch: async (request, attempt) => {
          const result = await subject.dispatch(request, attempt);
          if (!result.dispatched) refused = [request, attempt, context];
          return result;
        },
      };
    };
    const results = await runWorkerConformance(make, { scenarios: ['session-replacement'] });
    expect(results).toMatchObject([{ passed: false, step: 'started-work-matches-dispatch' }]);
  });

  test('passes a subject that only rebuilds it with its fields in another order', async () => {
    const reversed = <Value extends object>(value: Value) =>
      Object.fromEntries(Object.entries(value).toReversed()) as Value;
    const make = starting((r, a, c) => [reversed(r), reversed(a), c]);
    expect(await failuresOf(make)).toEqual({});
  });
});

/** A conforming subject in which a refused registration still has an effect. */
const afterRefusal =
  (effect: (subject: WorkerConformanceSubject) => Register): Make =>
  (environment) => {
    const subject = createMemorySubject(environment);
    return { ...subject, register: effect(subject) };
  };
type Register = WorkerConformanceSubject['register'];

describe('a refused registration', () => {
  test('fails a subject in which it replaces the live session', async () => {
    let live: Parameters<Register> | undefined;
    const make = afterRefusal((subject) => async (request, caller) => {
      const response = await subject.register(request, caller);
      if (response.outcome === 'accepted') live = [request, caller];
      else if (live) await subject.register({ ...live[0], workerId: 'worker-9' }, live[1]);
      return response;
    });
    expect(await failuresOf(make)).toMatchObject(
      at('refused-registration-keeps-session', [
        'simultaneous-claims',
        'cross-principal-refusal',
        'redaction',
      ]),
    );
  });
});

/**
 * A subject whose pairing call begins only once the one of its kind before it has reached its
 * write or answered, which is the worst timing for a race.
 */
function lagging(
  environment: WorkerConformanceEnvironment,
  defect?: Parameters<typeof createMemorySubject>[1],
): WorkerConformanceSubject {
  const latest = new Map<string, Promise<void>>();
  let reached = () => {};
  const subject = createMemorySubject(
    {
      ...environment,
      beforePairingCommit: () => {
        reached();
        return environment.beforePairingCommit();
      },
    },
    defect,
  );
  return {
    ...subject,
    pair: async (command, caller) => {
      const before = latest.get(command.kind);
      const mine = Promise.withResolvers<void>();
      latest.set(command.kind, mine.promise);
      await before;
      reached = mine.resolve;
      try {
        return await subject.pair(command, caller);
      } finally {
        mine.resolve();
      }
    },
  };
}

describe('pairing calls that start one after another', () => {
  test.each([
    ['unfenced-start', 'one-identity-admitted'],
    ['unfenced-claim', 'one-claim-admitted'],
  ] as const)('still fail a subject with an %s', async (defect, step) => {
    const results = await runWorkerConformance((environment) => lagging(environment, defect), {
      scenarios: ['simultaneous-claims'],
    });
    expect(results).toMatchObject([{ passed: false, step }]);
  });

  test('pass the conforming subject', async () => {
    expect(await failuresOf((environment) => lagging(environment))).toEqual({});
  });
});

describe('a secret that only serializing shows', () => {
  class Entry {
    readonly #proof: string;
    constructor(proof: string) {
      this.#proof = proof;
    }
    toJSON() {
      return { proof: this.#proof };
    }
  }

  test.each([
    ['a URL', (proof: string) => new URL(`https://control.example.test/?proof=${proof}`)],
    ['Headers', (proof: string) => new Headers({ authorization: `Bearer ${proof}` })],
    ['an object with toJSON', (proof: string) => new Entry(proof)],
    ['bytes', (proof: string) => new TextEncoder().encode(proof)],
    ['a Map', (proof: string) => new Map([['proof', proof]])],
    ['a Set', (proof: string) => new Set([proof])],
    ['a property name', (proof: string) => ({ [proof]: true })],
    ['a symbol', (proof: string) => Symbol(proof)],
    ['a hidden property', (proof: string) => Object.defineProperty({}, 'proof', { value: proof })],
  ] as const)('is found in %s', async (_, holding) => {
    const results = await runWorkerConformance(
      (environment) => {
        const subject = createMemorySubject(environment);
        const kept: unknown[] = [];
        return {
          ...subject,
          register: (request, caller) => {
            kept.push(holding(caller.proof));
            return subject.register(request, caller);
          },
          publicRecord: async () => {
            const record = await subject.publicRecord();
            return { ...record, traces: [record.traces, kept] };
          },
        };
      },
      { scenarios: ['redaction'] },
    );
    expect(results).toMatchObject([{ passed: false, step: 'traces-redacted' }]);
  });
});

describe('disposal', () => {
  test('disposes a subject that arrives after the abort, once, without delaying the result', async () => {
    const limit = new AbortController();
    const held = Promise.withResolvers<WorkerConformanceSubject>();
    const disposed = Promise.withResolvers<void>();
    let disposals = 0;
    let made: WorkerConformanceSubject | undefined;
    const results = await runWorkerConformance(
      (environment) => {
        made = createMemorySubject(environment);
        limit.abort();
        return held.promise;
      },
      { scenarios: ['pairing-once'], signal: limit.signal },
    );
    expect(results).toMatchObject([{ step: 'subject-created' }]);
    expect(disposals).toBe(0);
    held.resolve({
      ...made!,
      dispose: async () => {
        disposals += 1;
        disposed.resolve();
      },
    });
    await disposed.promise;
    expect(disposals).toBe(1);
  });

  const failingDisposals: ReadonlyArray<readonly [string, WorkerConformanceSubject['dispose']]> = [
    [
      'throws synchronously',
      () => {
        throw new Error('dispose blew up');
      },
    ],
    ['returns no promise', (() => undefined) as unknown as WorkerConformanceSubject['dispose']],
    ['rejects', () => Promise.reject(new Error('dispose blew up'))],
  ];

  test.each(failingDisposals)(
    'reports the failed scenario and calls a dispose that %s once',
    async (_, dispose) => {
      let disposals = 0;
      const results = await runWorkerConformance(
        (environment) => ({
          ...createMemorySubject(environment),
          heartbeat: async () => {
            throw new Error('no heartbeat');
          },
          dispose: () => {
            disposals += 1;
            return dispose();
          },
        }),
        { scenarios: ['pairing-once'] },
      );
      expect(results).toMatchObject([{ step: 'first-heartbeat-accepted' }]);
      expect(disposals).toBe(1);
    },
  );

  test('calls a dispose that fails a passing scenario only once', async () => {
    let disposals = 0;
    const results = await runWorkerConformance(
      (environment) => ({
        ...createMemorySubject(environment),
        dispose: () => {
          disposals += 1;
          return Promise.reject(new Error('dispose blew up'));
        },
      }),
      { scenarios: ['pairing-once'] },
    );
    expect(results).toMatchObject([{ step: 'subject-disposed' }]);
    expect(disposals).toBe(1);
  });
});
