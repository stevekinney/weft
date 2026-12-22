import { describe, expect, test } from 'bun:test';

import {
  dispatchWorkerActivity,
  recheckWorkerCandidate,
  selectWorkerCandidate,
  type WorkerActivityRequest,
  type WorkerEligibilitySnapshot,
  type WorkerRefusal,
  type WorkerRefusalOutcome,
  type WorkerRefusalReason,
  type WorkerSessionRecord,
} from './worker-contracts.ts';

import {
  acceptedWith,
  attempt,
  baseRecord,
  candidateOf,
  claimsWith,
  connections,
  createMockAdapter,
  freshnessWindow,
  grant,
  invocationCount,
  lastSeenAt,
  modelConnection,
  otherConnection,
  recordWith,
  request,
  selectAndDispatch,
  snapshotOf,
  temporalRecord,
} from './worker-eligibility.test-support.ts';

const sentinel = 'SENTINEL_9f3a7c1e';

/** Logs what a reviewer needs to see: the accepted candidate or refusal reason, and the invocation count. */
function log(name: string, verdict: string): void {
  console.info(`[eligibility] ${name}: ${verdict}`);
}

function selectionVerdict(selection: ReturnType<typeof selectWorkerCandidate>): string {
  return selection.ok
    ? `accepted ${selection.selected.registrationId}`
    : `refused ${selection.outcome}/${selection.reason}`;
}

/** One adapter per registration: the fixture Worker and a second Worker verified only for the other connection. */
function fallbackAdapters() {
  return new Map([
    ['registration-1', createMockAdapter()],
    ['registration-other', createMockAdapter()],
  ]);
}

/** Selects and dispatches through one mock adapter per candidate registration, so invocations are measured. */
async function drive(activityRequest: WorkerActivityRequest, current: WorkerEligibilitySnapshot) {
  const adapters = new Map(
    current.candidates.map(({ record }) => [record.registrationId, createMockAdapter()]),
  );
  const { selection } = await selectAndDispatch({
    request: activityRequest,
    adapters,
    readSnapshot: () => current,
  });
  return { adapters, selection };
}

/** A grant-covered healthy second connection and Worker, with the requested connection in `status`. */
function fallbackSnapshot(requested: Readonly<{ status: 'available' | 'offline' | 'exhausted' }>) {
  return snapshotOf({
    connections: [{ ...connections[0], status: requested.status }, connections[1]],
    candidates: [
      candidateOf(baseRecord),
      candidateOf(
        recordWith({
          workerId: 'worker-other',
          registrationId: 'registration-other',
          accepted: { ...baseRecord.accepted, verifiedConnections: [otherConnection] },
        }),
      ),
    ],
  });
}

function refusalOf(selection: ReturnType<typeof selectWorkerCandidate>): WorkerRefusal | undefined {
  return selection.ok ? undefined : { outcome: selection.outcome, reason: selection.reason };
}

describe('selectWorkerCandidate', () => {
  test('the fixture Worker is the baseline every refusal departs from', async () => {
    const { adapters, selection } = await drive(request, snapshotOf());
    log('baseline', `${selectionVerdict(selection)}; invocations ${invocationCount(adapters)}`);
    expect(invocationCount(adapters)).toBe(1);
    expect(selection).toEqual({
      ok: true,
      operationId: 'operation-1',
      selected: { workerId: 'worker-weft-1', registrationId: 'registration-1', generation: 3 },
      decisions: [
        {
          identity: { workerId: 'worker-weft-1', registrationId: 'registration-1', generation: 3 },
          eligible: true,
        },
      ],
    });
  });

  // Each row changes exactly one thing from the baseline, so each fails if its guard is removed.
  const refusals: ReadonlyArray<
    Readonly<{
      name: string;
      request?: WorkerActivityRequest;
      snapshot?: Partial<WorkerEligibilitySnapshot>;
      expected: WorkerRefusal;
    }>
  > = [
    {
      name: 'a required capability outside the vocabulary',
      request: { ...request, requiredCapabilities: ['model-access', 'root-shell'] },
      expected: { outcome: 'unavailable', reason: 'unknown_feature' },
    },
    {
      name: 'a revoked grant',
      snapshot: { grant: { ...grant, revoked: true } },
      expected: { outcome: 'revoked', reason: 'grant_revoked' },
    },
    {
      name: 'a grant for another principal',
      snapshot: { grant: { ...grant, principal: 'principal-2' } },
      expected: { outcome: 'revoked', reason: 'grant_principal_mismatch' },
    },
    {
      name: 'a grant for another scope',
      snapshot: { grant: { ...grant, scope: 'scope-other' } },
      expected: { outcome: 'revoked', reason: 'grant_scope_mismatch' },
    },
    {
      name: 'a grant without the activity',
      snapshot: { grant: { ...grant, activities: ['chargeCard'] } },
      expected: { outcome: 'revoked', reason: 'grant_activity_missing' },
    },
    {
      name: 'a grant without the capability',
      snapshot: { grant: { ...grant, capabilities: [] } },
      expected: { outcome: 'revoked', reason: 'grant_capability_missing' },
    },
    {
      name: 'a grant without the billing intent',
      snapshot: { grant: { ...grant, billingIntents: ['billing-intent-2'] } },
      expected: { outcome: 'revoked', reason: 'grant_billing_missing' },
    },
    {
      name: 'a grant without the connection',
      snapshot: { grant: { ...grant, connections: [otherConnection] } },
      expected: { outcome: 'revoked', reason: 'grant_connection_missing' },
    },
    {
      name: 'a connection the control plane does not know',
      snapshot: { connections: [connections[1]] },
      expected: { outcome: 'unavailable', reason: 'connection_unknown' },
    },
    {
      name: 'a revoked connection',
      snapshot: { connections: [{ ...connections[0], status: 'revoked' }, connections[1]] },
      expected: { outcome: 'revoked', reason: 'connection_revoked' },
    },
    {
      name: 'a changed connection revision',
      snapshot: { connections: [{ ...connections[0], revision: 8 }, connections[1]] },
      expected: { outcome: 'changed', reason: 'connection_revision_changed' },
    },
    {
      name: 'an offline connection',
      snapshot: { connections: [{ ...connections[0], status: 'offline' }, connections[1]] },
      expected: { outcome: 'offline', reason: 'connection_offline' },
    },
    {
      name: 'an exhausted connection',
      snapshot: { connections: [{ ...connections[0], status: 'exhausted' }, connections[1]] },
      expected: { outcome: 'capacity-limited', reason: 'connection_exhausted' },
    },
    {
      name: 'a Worker in another scope',
      snapshot: { candidates: [candidateOf(recordWith({ scope: 'scope-other' }))] },
      expected: { outcome: 'changed', reason: 'scope_changed' },
    },
    {
      name: 'a Worker in another installation',
      snapshot: { candidates: [candidateOf(recordWith({ installationId: 'installation-2' }))] },
      expected: { outcome: 'changed', reason: 'installation_changed' },
    },
    {
      name: 'a newer generation than the request expects',
      snapshot: { candidates: [candidateOf(recordWith({ generation: 4 }))] },
      expected: { outcome: 'changed', reason: 'generation_changed' },
    },
    {
      name: 'an older generation than the request expects',
      snapshot: { candidates: [candidateOf(recordWith({ generation: 2 }))] },
      expected: { outcome: 'changed', reason: 'generation_changed' },
    },
    {
      name: 'a superseded Worker',
      snapshot: { candidates: [candidateOf(recordWith({ lifecycle: 'superseded' }))] },
      expected: { outcome: 'changed', reason: 'generation_changed' },
    },
    {
      name: 'a removed Worker',
      snapshot: { candidates: [candidateOf(recordWith({ lifecycle: 'removed' }))] },
      expected: { outcome: 'unavailable', reason: 'worker_not_active' },
    },
    {
      name: 'a draining Worker',
      snapshot: { candidates: [candidateOf(recordWith({ lifecycle: 'draining' }))] },
      expected: { outcome: 'unavailable', reason: 'worker_draining' },
    },
    {
      name: 'a heartbeat one millisecond past the freshness window',
      snapshot: { now: lastSeenAt + freshnessWindow + 1 },
      expected: { outcome: 'offline', reason: 'heartbeat_stale' },
    },
    {
      name: 'a heartbeat past three freshness windows',
      snapshot: { now: lastSeenAt + freshnessWindow * 3 + 1 },
      expected: { outcome: 'offline', reason: 'heartbeat_stale' },
    },
    {
      name: 'disabled local permission',
      snapshot: { candidates: [candidateOf(baseRecord, { localPermission: 'disabled' })] },
      expected: { outcome: 'revoked', reason: 'local_permission_disabled' },
    },
    {
      // `chargeCard` is in `claims.activities` but the server did not accept it.
      name: 'an activity the Worker claims but the server did not accept',
      request: { ...request, activity: 'chargeCard' },
      expected: { outcome: 'unavailable', reason: 'activity_not_accepted' },
    },
    {
      name: 'an activity the Worker never claimed',
      request: { ...request, activity: 'refundCard' },
      expected: { outcome: 'unavailable', reason: 'activity_not_accepted' },
    },
    {
      name: 'an unsupported runtime',
      request: { ...request, runtimes: ['deno'] },
      expected: { outcome: 'unavailable', reason: 'runtime_unsupported' },
    },
    {
      name: 'an empty runtime list',
      request: { ...request, runtimes: [] },
      expected: { outcome: 'unavailable', reason: 'runtime_unsupported' },
    },
    {
      name: 'a capability the server denied',
      snapshot: {
        candidates: [
          candidateOf(recordWith({ grants: [{ capability: 'model-access', decision: 'denied' }] })),
        ],
      },
      expected: { outcome: 'unavailable', reason: 'capability_unavailable' },
    },
    {
      name: 'a capability the server never decided',
      snapshot: { candidates: [candidateOf(recordWith({ grants: [] }))] },
      expected: { outcome: 'unavailable', reason: 'capability_unavailable' },
    },
    {
      name: 'a capability the Worker did not declare',
      snapshot: { candidates: [candidateOf(claimsWith({ capabilities: ['cancellation'] }))] },
      expected: { outcome: 'unavailable', reason: 'capability_unavailable' },
    },
    {
      // The Worker still claims the connection; the server just did not verify it.
      name: 'a connection the server did not verify for the Worker',
      snapshot: { candidates: [candidateOf(acceptedWith({ verifiedConnections: [] }))] },
      expected: { outcome: 'unavailable', reason: 'connection_not_verified' },
    },
    {
      name: 'no free capacity',
      snapshot: { candidates: [candidateOf(baseRecord, { inFlight: 8 })] },
      expected: { outcome: 'capacity-limited', reason: 'no_capacity' },
    },
    {
      name: 'in-flight above the accepted concurrency',
      snapshot: { candidates: [candidateOf(baseRecord, { inFlight: 9 })] },
      expected: { outcome: 'capacity-limited', reason: 'no_capacity' },
    },
    {
      name: 'an in-flight count that is not a number',
      snapshot: { candidates: [candidateOf(baseRecord, { inFlight: Number.NaN })] },
      expected: { outcome: 'capacity-limited', reason: 'no_capacity' },
    },
    {
      name: 'no candidates',
      snapshot: { candidates: [] },
      expected: { outcome: 'unavailable', reason: 'no_candidates' },
    },
  ];

  test.each(refusals)(
    'refuses $name',
    async ({ name, request: requestOverride, snapshot, expected }) => {
      const current = snapshotOf(snapshot);
      const { adapters, selection } = await drive(requestOverride ?? request, current);
      log(name, `${selectionVerdict(selection)}; invocations ${invocationCount(adapters)}`);
      expect(refusalOf(selection)).toEqual(expected);
      expect(invocationCount(adapters)).toBe(0);
    },
  );

  // Each pair holds at once on one Worker. A revocation or a replacement is never hidden.
  const pairs: ReadonlyArray<
    Readonly<{
      name: string;
      request?: WorkerActivityRequest;
      snapshot: Partial<WorkerEligibilitySnapshot>;
      expected: WorkerRefusal;
    }>
  > = [
    {
      name: 'a revoked grant and a stale heartbeat',
      snapshot: { grant: { ...grant, revoked: true }, now: lastSeenAt + freshnessWindow + 1 },
      expected: { outcome: 'revoked', reason: 'grant_revoked' },
    },
    {
      name: 'a revoked grant and an unknown feature',
      request: { ...request, requiredCapabilities: ['model-access', 'root-shell'] },
      snapshot: { grant: { ...grant, revoked: true } },
      expected: { outcome: 'revoked', reason: 'grant_revoked' },
    },
    {
      name: 'a revoked connection and an unknown feature',
      request: { ...request, requiredCapabilities: ['model-access', 'root-shell'] },
      snapshot: { connections: [{ ...connections[0], status: 'revoked' }, connections[1]] },
      expected: { outcome: 'revoked', reason: 'connection_revoked' },
    },
    {
      name: 'disabled local permission and a stale heartbeat',
      snapshot: {
        candidates: [candidateOf(baseRecord, { localPermission: 'disabled' })],
        now: lastSeenAt + freshnessWindow + 1,
      },
      expected: { outcome: 'revoked', reason: 'local_permission_disabled' },
    },
    {
      name: 'disabled local permission and an unknown feature',
      request: { ...request, requiredCapabilities: ['model-access', 'root-shell'] },
      snapshot: { candidates: [candidateOf(baseRecord, { localPermission: 'disabled' })] },
      expected: { outcome: 'revoked', reason: 'local_permission_disabled' },
    },
    {
      name: 'disabled local permission and an offline connection',
      snapshot: {
        candidates: [candidateOf(baseRecord, { localPermission: 'disabled' })],
        connections: [{ ...connections[0], status: 'offline' }, connections[1]],
      },
      expected: { outcome: 'revoked', reason: 'local_permission_disabled' },
    },
    {
      name: 'a superseded record and a registered newer generation',
      snapshot: {
        candidates: [
          candidateOf(recordWith({ lifecycle: 'superseded' })),
          candidateOf(recordWith({ generation: 4, registrationId: 'registration-2' })),
        ],
      },
      expected: { outcome: 'changed', reason: 'generation_changed' },
    },
    {
      name: 'disabled local permission on a foreign record and a stale pinned one',
      snapshot: {
        candidates: [
          candidateOf(recordWith({ scope: 'scope-other', registrationId: 'r-foreign' }), {
            localPermission: 'disabled',
          }),
          candidateOf(recordWith({ lastSeenAt: lastSeenAt - freshnessWindow - 1 })),
        ],
      },
      expected: { outcome: 'offline', reason: 'heartbeat_stale' },
    },
    {
      name: 'a revoked grant and disabled local permission',
      snapshot: {
        grant: { ...grant, revoked: true },
        candidates: [candidateOf(baseRecord, { localPermission: 'disabled' })],
      },
      expected: { outcome: 'revoked', reason: 'grant_revoked' },
    },
    {
      name: 'an offline connection when no candidate is the pinned registration',
      snapshot: {
        connections: [{ ...connections[0], status: 'offline' }, connections[1]],
        candidates: [candidateOf(recordWith({ scope: 'scope-other' }))],
      },
      expected: { outcome: 'offline', reason: 'connection_offline' },
    },
    {
      name: 'a revoked grant with no candidates',
      snapshot: { grant: { ...grant, revoked: true }, candidates: [] },
      expected: { outcome: 'revoked', reason: 'grant_revoked' },
    },
    {
      // A grant cannot name a feature outside the vocabulary, so it is not "missing" from it.
      name: 'an unknown feature with an otherwise complete grant',
      request: { ...request, requiredCapabilities: ['root-shell'] },
      snapshot: {},
      expected: { outcome: 'unavailable', reason: 'unknown_feature' },
    },
    {
      name: 'a connection from another scope with the same identifier in the grant',
      snapshot: {
        grant: { ...grant, connections: [{ scope: 'scope-other', id: modelConnection.id }] },
      },
      expected: { outcome: 'revoked', reason: 'grant_connection_missing' },
    },
    {
      name: 'a verified connection from another scope with the same identifier',
      snapshot: {
        candidates: [
          candidateOf(
            acceptedWith({
              verifiedConnections: [{ scope: 'scope-other', id: modelConnection.id }],
            }),
          ),
        ],
      },
      expected: { outcome: 'unavailable', reason: 'connection_not_verified' },
    },
    {
      name: 'a grant for a different capability only',
      snapshot: { grant: { ...grant, capabilities: ['harness-access'] } },
      expected: { outcome: 'revoked', reason: 'grant_capability_missing' },
    },
    {
      name: 'a grant covering one of two required capabilities',
      request: { ...request, requiredCapabilities: ['model-access', 'cancellation'] },
      snapshot: {},
      expected: { outcome: 'revoked', reason: 'grant_capability_missing' },
    },
    {
      name: 'a Worker granted one of two required capabilities',
      request: { ...request, requiredCapabilities: ['model-access', 'cancellation'] },
      snapshot: { grant: { ...grant, capabilities: ['model-access', 'cancellation'] } },
      expected: { outcome: 'unavailable', reason: 'capability_unavailable' },
    },
  ];

  test.each(pairs)('reports $name', ({ request: requestOverride, snapshot, expected }) => {
    const selection = selectWorkerCandidate(requestOverride ?? request, snapshotOf(snapshot));
    expect(refusalOf(selection)).toEqual(expected);
  });

  test('ranks by the accepted concurrency, not the claimed one', () => {
    const claimsMore = recordWith({
      workerId: 'worker-a',
      registrationId: 'r-a',
      claims: { ...baseRecord.claims, concurrency: 20 },
    });
    const acceptedMore = recordWith({
      workerId: 'worker-b',
      registrationId: 'r-b',
      accepted: { ...baseRecord.accepted, concurrency: 10 },
    });
    const selection = selectWorkerCandidate(
      request,
      snapshotOf({ candidates: [candidateOf(claimsMore), candidateOf(acceptedMore)] }),
    );
    expect(selection.ok && selection.selected.workerId).toBe('worker-b');
  });

  // Each of these hides a field from a copy of the request while a plain read still sees it.
  const disguised: ReadonlyArray<readonly [string, () => WorkerActivityRequest]> = [
    [
      'the connection on the prototype',
      () => {
        const { connection, ...own } = request;
        return Object.assign(Object.create({ connection }) as object, own);
      },
    ],
    [
      'a nested reference on the prototype',
      () => ({
        ...request,
        connection: Object.assign(Object.create({ reference: modelConnection }) as object, {
          revision: 7,
        }) as NonNullable<WorkerActivityRequest['connection']>,
      }),
    ],
    [
      'a non-enumerable connection',
      () =>
        Object.defineProperty({ ...request }, 'connection', {
          value: request.connection,
          enumerable: false,
        }),
    ],
    [
      'an accessor',
      () =>
        Object.defineProperty({ ...request }, 'activity', {
          get: () => 'sendEmail',
          enumerable: true,
        }),
    ],
    [
      // The type forbids it, so only an untyped caller can set an optional field to `undefined`.
      'an optional field set to undefined',
      () => ({ ...request, connection: undefined }) as unknown as WorkerActivityRequest,
    ],
    ['a class instance', () => Object.assign(new Map(), request)],
  ];

  test.each(disguised)('refuses a request with %s on every path', async (name, build) => {
    const offline = snapshotOf({
      connections: [{ ...connections[0], status: 'offline' }, connections[1]],
    });
    for (const current of [offline, snapshotOf()]) {
      const expected = { outcome: 'unavailable', reason: 'unsafe_request' } as const;
      expect(refusalOf(selectWorkerCandidate(build(), current))).toEqual(expected);
      const identity = {
        workerId: 'worker-weft-1',
        registrationId: 'registration-1',
        generation: 3,
      };
      expect(recheckWorkerCandidate(build(), identity, current)).toEqual({
        ok: false,
        ...expected,
      });
      const mock = createMockAdapter();
      const result = await dispatchWorkerActivity({
        adapter: mock.adapter,
        request: build(),
        attempt,
        selected: identity,
        readSnapshot: () => current,
        signal: new AbortController().signal,
      });
      const verdict = result.dispatched
        ? 'dispatched'
        : `refused ${result.outcome}/${result.reason}`;
      log(name, `${verdict}; invocations ${mock.calls.length}`);
      expect(result).toEqual({ dispatched: false, ...expected });
      expect(mock.calls).toHaveLength(0);
    }
  });

  test('accepts the exact freshness deadline and the last free slot', () => {
    const atDeadline = snapshotOf({
      now: lastSeenAt + freshnessWindow,
      candidates: [candidateOf(baseRecord, { inFlight: 7 })],
    });
    expect(selectWorkerCandidate(request, atDeadline).ok).toBe(true);
    expect(
      selectWorkerCandidate(request, { ...atDeadline, now: lastSeenAt + freshnessWindow + 1 }).ok,
    ).toBe(false);
  });

  test('a request that names no connection, billing intent or runtime needs none', () => {
    const bare: WorkerActivityRequest = {
      operationId: 'operation-2',
      principal: 'principal-1',
      scope: 'scope-main',
      installationId: 'installation-1',
      expectedGeneration: 3,
      activity: 'sendEmail',
      requiredCapabilities: [],
    };
    const noConnectionSnapshot = snapshotOf({
      connections: [],
      candidates: [candidateOf(acceptedWith({ verifiedConnections: [] }))],
    });
    expect(selectWorkerCandidate(bare, noConnectionSnapshot).ok).toBe(true);
  });

  test('a Worker claim without a server decision is never an authority', () => {
    // Claims every activity and capability; the server accepted and granted none of them.
    const overclaiming = recordWith({
      grants: [],
      accepted: { activities: ['sendEmail'], concurrency: 8, verifiedConnections: [] },
      claims: {
        ...baseRecord.claims,
        activities: ['sendEmail', 'chargeCard'],
        capabilities: ['model-access', 'harness-access'],
      },
    });
    const wantsCharge = { ...request, activity: 'chargeCard' };
    const selection = selectWorkerCandidate(
      wantsCharge,
      snapshotOf({ candidates: [candidateOf(overclaiming)] }),
    );
    expect(refusalOf(selection)?.reason).toBe('activity_not_accepted');
  });

  describe('with several candidates', () => {
    const good = recordWith({
      workerId: 'worker-good',
      registrationId: 'registration-good',
    });
    const bad: ReadonlyArray<readonly [string, WorkerSessionRecord, WorkerRefusalReason]> = [
      ['changed scope', recordWith({ workerId: 'w-scope', scope: 'scope-other' }), 'scope_changed'],
      [
        'stale heartbeat',
        recordWith({ workerId: 'w-stale', lastSeenAt: lastSeenAt - freshnessWindow - 1 }),
        'heartbeat_stale',
      ],
      [
        'unsupported activity',
        recordWith({
          workerId: 'w-activity',
          accepted: { ...baseRecord.accepted, activities: [] },
        }),
        'activity_not_accepted',
      ],
      [
        'unverified connection',
        recordWith({
          workerId: 'w-connection',
          accepted: { ...baseRecord.accepted, verifiedConnections: [] },
        }),
        'connection_not_verified',
      ],
    ];

    test('only the current, authorized and matching Worker qualifies', async () => {
      const candidates = [...bad.map(([, record]) => candidateOf(record)), candidateOf(good)];
      const { adapters, selection } = await drive(request, snapshotOf({ candidates }));
      log('several', `${selectionVerdict(selection)}; invocations ${invocationCount(adapters)}`);
      expect(invocationCount(adapters)).toBe(1);
      expect(adapters.get('registration-good')?.calls).toHaveLength(1);
      expect(selection.ok && selection.selected.workerId).toBe('worker-good');
      expect(selection.decisions.filter((decision) => decision.eligible)).toHaveLength(1);
      expect(
        selection.decisions.map((decision) => (decision.eligible ? 'eligible' : decision.reason)),
      ).toEqual([...bad.map(([, , reason]) => reason), 'eligible']);
    });

    test('the result does not depend on candidate order', () => {
      const candidates = [...bad.map(([, record]) => candidateOf(record)), candidateOf(good)];
      const forward = selectWorkerCandidate(request, snapshotOf({ candidates }));
      const backward = selectWorkerCandidate(
        request,
        snapshotOf({ candidates: candidates.toReversed() }),
      );
      expect(backward.ok && forward.ok && backward.selected).toEqual(
        forward.ok && forward.selected,
      );
    });

    test('free capacity picks the winner, then the lowest worker identifier', () => {
      const busier = candidateOf(recordWith({ workerId: 'worker-a', registrationId: 'r-a' }), {
        inFlight: 5,
      });
      const roomier = candidateOf(recordWith({ workerId: 'worker-c', registrationId: 'r-a' }), {
        inFlight: 1,
      });
      const tied = candidateOf(recordWith({ workerId: 'worker-b', registrationId: 'r-z' }), {
        inFlight: 1,
      });
      const selection = selectWorkerCandidate(
        request,
        snapshotOf({ candidates: [busier, roomier, tied] }),
      );
      expect(selection.ok && selection.selected.workerId).toBe('worker-b');
      const sameWorker = selectWorkerCandidate(
        request,
        snapshotOf({
          candidates: [
            candidateOf(recordWith({ registrationId: 'r-2' })),
            candidateOf(recordWith({ registrationId: 'r-1' })),
          ],
        }),
      );
      expect(sameWorker.ok && sameWorker.selected.registrationId).toBe('r-1');
    });

    test('with none eligible, the highest-precedence outcome is reported', () => {
      const stale = candidateOf(recordWith({ workerId: 'w-1', lastSeenAt: lastSeenAt - 60_000 }));
      const full = candidateOf(recordWith({ workerId: 'w-2' }), { inFlight: 8 });
      const unsupported = candidateOf(
        recordWith({ workerId: 'w-3', accepted: { ...baseRecord.accepted, activities: [] } }),
      );
      const disabled = candidateOf(recordWith({ workerId: 'w-5' }), {
        localPermission: 'disabled',
      });
      const order: ReadonlyArray<readonly [readonly (typeof stale)[], WorkerRefusalOutcome]> = [
        [[stale], 'offline'],
        [[stale, full], 'capacity-limited'],
        [[stale, full, unsupported], 'unavailable'],
        [[stale, full, unsupported, disabled], 'revoked'],
      ];
      for (const [candidates, outcome] of order) {
        const selection = selectWorkerCandidate(request, snapshotOf({ candidates }));
        expect(refusalOf(selection)?.outcome).toBe(outcome);
      }
    });

    test('the reported reason does not depend on candidate order', () => {
      const unsupported = candidateOf(
        recordWith({ workerId: 'w-a', accepted: { ...baseRecord.accepted, activities: [] } }),
      );
      const unverified = candidateOf(
        recordWith({
          workerId: 'w-b',
          accepted: { ...baseRecord.accepted, verifiedConnections: [] },
        }),
      );
      for (const candidates of [
        [unsupported, unverified],
        [unverified, unsupported],
      ]) {
        const selection = selectWorkerCandidate(request, snapshotOf({ candidates }));
        expect(refusalOf(selection)).toEqual({
          outcome: 'unavailable',
          reason: 'activity_not_accepted',
        });
      }
    });

    test('a replaced or foreign registration does not mask the pinned Worker', () => {
      const replaced = candidateOf(
        recordWith({
          workerId: 'w-old',
          registrationId: 'r-old',
          generation: 2,
          lifecycle: 'superseded',
        }),
      );
      const foreign = candidateOf(
        recordWith({ workerId: 'w-foreign', registrationId: 'r-foreign', scope: 'scope-other' }),
      );
      const stalePinned = candidateOf(recordWith({ lastSeenAt: lastSeenAt - freshnessWindow - 1 }));
      const selection = selectWorkerCandidate(
        request,
        snapshotOf({ candidates: [replaced, foreign, stalePinned] }),
      );
      expect(refusalOf(selection)).toEqual({ outcome: 'offline', reason: 'heartbeat_stale' });
      // Every candidate is still listed, with its own reason.
      expect(selection.decisions.map((decision) => !decision.eligible && decision.reason)).toEqual([
        'generation_changed',
        'scope_changed',
        'heartbeat_stale',
      ]);
    });

    test('with no candidate at the pinned registration, the outcome is changed', () => {
      const selection = selectWorkerCandidate(
        request,
        snapshotOf({
          candidates: [
            candidateOf(recordWith({ scope: 'scope-other' })),
            candidateOf(recordWith({ generation: 4, workerId: 'w-new', registrationId: 'r-new' })),
          ],
        }),
      );
      expect(refusalOf(selection)?.outcome).toBe('changed');
    });
  });

  test('equivalent Weft and Temporal descriptors give identical decisions', () => {
    expect(baseRecord.claims.engine.kind).toBe('weft');
    expect(temporalRecord.claims.engine.kind).toBe('temporal');
    const cases: ReadonlyArray<Partial<WorkerEligibilitySnapshot>> = [
      {},
      { now: lastSeenAt + freshnessWindow + 1 },
      { grant: { ...grant, revoked: true } },
      { connections: [{ ...connections[0], status: 'offline' }, connections[1]] },
    ];
    for (const overrides of cases) {
      const weft = selectWorkerCandidate(
        request,
        snapshotOf({ ...overrides, candidates: [candidateOf(baseRecord)] }),
      );
      const temporal = selectWorkerCandidate(
        request,
        snapshotOf({ ...overrides, candidates: [candidateOf(temporalRecord)] }),
      );
      expect(temporal).toEqual(weft);
    }
  });

  test('no engine, queue name or discovery response is read as authority', () => {
    const queueNamedLikeAGrant = {
      ...temporalRecord,
      claims: {
        ...temporalRecord.claims,
        engine: { kind: 'temporal', namespace: 'principal-1', taskQueue: 'grant-sendEmail' },
      },
    } satisfies WorkerSessionRecord;
    const selection = selectWorkerCandidate(
      request,
      snapshotOf({
        grant: { ...grant, activities: [] },
        candidates: [candidateOf(queueNamedLikeAGrant)],
      }),
    );
    expect(refusalOf(selection)?.reason).toBe('grant_activity_missing');
  });

  test('reasons are fixed, and no record content reaches a decision', () => {
    const labelled = claimsWith({
      sdkVersion: sentinel,
      connections: [
        {
          kind: 'model',
          reference: modelConnection,
          summary: { label: sentinel, availability: 'available' },
        },
      ],
    });
    const selections = [
      selectWorkerCandidate(request, snapshotOf({ candidates: [candidateOf(labelled)] })),
      selectWorkerCandidate(
        { ...request, activity: sentinel },
        snapshotOf({
          grant: { ...grant, activities: [sentinel] },
          candidates: [candidateOf(labelled)],
        }),
      ),
    ];
    for (const selection of selections) {
      expect(JSON.stringify(selection)).not.toContain(sentinel);
    }
    const reasons = refusals.map((entry) => entry.expected.reason);
    expect(reasons.every((reason) => /^[a-z]+(?:_[a-z]+)+$/.test(reason))).toBe(true);
  });
});

describe('dispatchWorkerActivity', () => {
  const selected = { workerId: 'worker-weft-1', registrationId: 'registration-1', generation: 3 };
  const controller = new AbortController();

  /** A source whose current snapshot a test replaces between selection and dispatch. */
  function authority(initial: WorkerEligibilitySnapshot) {
    let current = initial;
    return {
      read: () => current,
      replace(next: WorkerEligibilitySnapshot) {
        current = next;
      },
    };
  }

  test('dispatches a still-authorized selection once, with the signal and an authority callback', async () => {
    const mock = createMockAdapter();
    const source = authority(snapshotOf());
    const selection = selectWorkerCandidate(request, source.read());
    expect(selection.ok).toBe(true);
    const result = await dispatchWorkerActivity({
      adapter: mock.adapter,
      request,
      attempt,
      selected,
      readSnapshot: source.read,
      signal: controller.signal,
    });
    log('dispatch', `${selectionVerdict(selection)}; invocations ${mock.calls.length}`);
    expect(result).toEqual({ dispatched: true });
    expect(mock.calls).toEqual([{ method: 'start', operationId: 'operation-1' }]);
    expect(mock.contexts[0]?.signal).toBe(controller.signal);
    expect(mock.contexts[0]?.currentAuthority()).toEqual({ ok: true });
  });

  // Each row mutates one thing after selection. The adapter must never be invoked.
  const mutations: ReadonlyArray<
    Readonly<{ name: string; next: Partial<WorkerEligibilitySnapshot>; expected: WorkerRefusal }>
  > = [
    {
      name: 'the grant is revoked',
      next: { grant: { ...grant, revoked: true } },
      expected: { outcome: 'revoked', reason: 'grant_revoked' },
    },
    {
      name: 'the connection revision changes',
      next: { connections: [{ ...connections[0], revision: 8 }, connections[1]] },
      expected: { outcome: 'changed', reason: 'connection_revision_changed' },
    },
    {
      name: 'the connection goes offline',
      next: { connections: [{ ...connections[0], status: 'offline' }, connections[1]] },
      expected: { outcome: 'offline', reason: 'connection_offline' },
    },
    {
      name: 'the connection is exhausted',
      next: { connections: [{ ...connections[0], status: 'exhausted' }, connections[1]] },
      expected: { outcome: 'capacity-limited', reason: 'connection_exhausted' },
    },
    {
      name: 'the heartbeat goes stale',
      next: { now: lastSeenAt + freshnessWindow + 1 },
      expected: { outcome: 'offline', reason: 'heartbeat_stale' },
    },
    {
      name: 'local permission is disabled',
      next: { candidates: [candidateOf(baseRecord, { localPermission: 'disabled' })] },
      expected: { outcome: 'revoked', reason: 'local_permission_disabled' },
    },
    {
      name: 'the Worker fills up',
      next: { candidates: [candidateOf(baseRecord, { inFlight: 8 })] },
      expected: { outcome: 'capacity-limited', reason: 'no_capacity' },
    },
    {
      name: 'the Worker is removed from the snapshot',
      next: { candidates: [] },
      expected: { outcome: 'changed', reason: 'registration_missing' },
    },
    {
      name: 'the registration is replaced by a newer generation',
      next: {
        candidates: [candidateOf(recordWith({ generation: 4, registrationId: 'registration-2' }))],
      },
      expected: { outcome: 'changed', reason: 'registration_missing' },
    },
    {
      name: 'the same registration is superseded',
      next: { candidates: [candidateOf(recordWith({ lifecycle: 'superseded' }))] },
      expected: { outcome: 'changed', reason: 'generation_changed' },
    },
    {
      name: 'the Worker starts draining',
      next: { candidates: [candidateOf(recordWith({ lifecycle: 'draining' }))] },
      expected: { outcome: 'unavailable', reason: 'worker_draining' },
    },
  ];

  test.each(mutations)(
    'refuses with zero invocations when $name',
    async ({ name, next, expected }) => {
      const mock = createMockAdapter();
      const source = authority(snapshotOf());
      const selection = selectWorkerCandidate(request, source.read());
      expect(selection.ok).toBe(true);
      source.replace(snapshotOf(next));
      const result = await dispatchWorkerActivity({
        adapter: mock.adapter,
        request,
        attempt,
        selected,
        readSnapshot: source.read,
        signal: controller.signal,
      });
      log(
        `dispatch after ${name}`,
        `selected ${selectionVerdict(selection)}; refused ${result.dispatched ? 'nothing' : `${result.outcome}/${result.reason}`}; invocations ${mock.calls.length}`,
      );
      expect(result).toEqual({ dispatched: false, ...expected });
      expect(mock.calls).toHaveLength(0);
    },
  );

  test('a different Worker that now qualifies does not inherit the authorization', async () => {
    const adapters = new Map([
      ['registration-1', createMockAdapter()],
      ['registration-other', createMockAdapter()],
    ]);
    const before = snapshotOf({ candidates: [candidateOf(baseRecord)] });
    const other = recordWith({ workerId: 'worker-other', registrationId: 'registration-other' });
    const after = snapshotOf({
      candidates: [candidateOf(recordWith({ lifecycle: 'superseded' })), candidateOf(other)],
    });
    // The selection happens against `before`; dispatch reads `after`.
    const selection = selectWorkerCandidate(request, before);
    expect(selection.ok).toBe(true);
    const mock = adapters.get('registration-1')!;
    const result = await dispatchWorkerActivity({
      adapter: mock.adapter,
      request,
      attempt,
      selected,
      readSnapshot: () => after,
      signal: controller.signal,
    });
    const verdict = result.dispatched ? 'dispatched' : `refused ${result.outcome}/${result.reason}`;
    log('replaced registration', `${verdict}; invocations ${invocationCount(adapters)}`);
    expect(result).toEqual({
      dispatched: false,
      outcome: 'changed',
      reason: 'generation_changed',
    });
    expect(invocationCount(adapters)).toBe(0);
    // The other Worker does qualify if asked afresh; it is just not the one that was authorized.
    expect(selectWorkerCandidate(request, after).ok).toBe(true);
  });

  test('an offline connection never falls back to another connection or payer', async () => {
    const adapters = fallbackAdapters();
    const offline = fallbackSnapshot({ status: 'offline' });
    const { selection, result } = await selectAndDispatch({
      request,
      adapters,
      readSnapshot: () => offline,
    });
    log(
      'offline connection',
      `${selectionVerdict(selection)}; invocations ${invocationCount(adapters)}`,
    );
    expect(refusalOf(selection)).toEqual({ outcome: 'offline', reason: 'connection_offline' });
    expect(result).toBeUndefined();
    expect(invocationCount(adapters)).toBe(0);
  });

  test('an exhausted connection never falls back to another connection or payer', async () => {
    const adapters = fallbackAdapters();
    const exhausted = fallbackSnapshot({ status: 'exhausted' });
    const { selection } = await selectAndDispatch({
      request,
      adapters,
      readSnapshot: () => exhausted,
    });
    expect(refusalOf(selection)).toEqual({
      outcome: 'capacity-limited',
      reason: 'connection_exhausted',
    });
    // Asking for the other billing intent the grant covers does not get past an exhausted connection.
    const otherPayer = await selectAndDispatch({
      request: { ...request, billingIntent: 'billing-intent-2' },
      adapters,
      readSnapshot: () => exhausted,
    });
    expect(otherPayer.selection.ok).toBe(false);
    expect(invocationCount(adapters)).toBe(0);
  });

  test('an offline pinned installation never falls back to a healthy one elsewhere', async () => {
    const adapters = fallbackAdapters();
    const snapshot = snapshotOf({
      candidates: [
        candidateOf(recordWith({ lastSeenAt: lastSeenAt - freshnessWindow - 1 })),
        candidateOf(
          recordWith({
            workerId: 'worker-other',
            registrationId: 'registration-other',
            installationId: 'installation-2',
            scope: 'scope-elsewhere',
          }),
        ),
      ],
    });
    const { selection } = await selectAndDispatch({
      request,
      adapters,
      readSnapshot: () => snapshot,
    });
    expect(refusalOf(selection)).toEqual({ outcome: 'offline', reason: 'heartbeat_stale' });
    expect(invocationCount(adapters)).toBe(0);
  });

  test('a Worker verified only for another connection never receives the request', async () => {
    const adapters = fallbackAdapters();
    const snapshot = fallbackSnapshot({ status: 'available' });
    const { selection, result } = await selectAndDispatch({
      request,
      adapters,
      readSnapshot: () => snapshot,
    });
    // The first Worker wins; the Worker verified only for the second connection is not tried.
    expect(selection.ok && selection.selected.registrationId).toBe('registration-1');
    expect(result).toEqual({ dispatched: true });
    expect(adapters.get('registration-other')?.calls).toHaveLength(0);
    expect(adapters.get('registration-1')?.calls).toHaveLength(1);
  });

  test('mutation between selection and execution reaches a running adapter through its callback', async () => {
    const mock = createMockAdapter();
    const hold = mock.holdStart();
    const source = authority(snapshotOf());
    const dispatching = dispatchWorkerActivity({
      adapter: mock.adapter,
      request,
      attempt,
      selected,
      readSnapshot: source.read,
      signal: controller.signal,
    });
    // `start` has been entered and is parked on the barrier; authority is read again from here on.
    expect(mock.calls).toEqual([{ method: 'start', operationId: 'operation-1' }]);
    const { currentAuthority } = mock.contexts[0]!;
    expect(currentAuthority()).toEqual({ ok: true });
    source.replace(snapshotOf({ grant: { ...grant, revoked: true } }));
    expect(currentAuthority()).toEqual({ ok: false, outcome: 'revoked', reason: 'grant_revoked' });
    hold.release();
    expect(await dispatching).toEqual({ dispatched: true });
    expect(mock.calls).toHaveLength(1);
  });
});

describe('a running attempt', () => {
  const selected = { workerId: 'worker-weft-1', registrationId: 'registration-1', generation: 3 };
  const oneSlot = acceptedWith({ concurrency: 1 });

  /** Dispatches into a held `start`, then asks the running attempt's authority against `later`. */
  async function authorityDuring(later: WorkerEligibilitySnapshot) {
    const mock = createMockAdapter();
    const hold = mock.holdStart();
    let current = snapshotOf({ candidates: [candidateOf(oneSlot)] });
    const dispatching = dispatchWorkerActivity({
      adapter: mock.adapter,
      request,
      attempt,
      selected,
      readSnapshot: () => current,
      signal: new AbortController().signal,
    });
    current = later;
    const check = mock.contexts[0]!.currentAuthority();
    hold.release();
    await dispatching;
    return check;
  }

  const draining = recordWith({
    lifecycle: 'draining',
    accepted: { ...baseRecord.accepted, concurrency: 1 },
  });

  test.each([
    ['its own slot fills the Worker', candidateOf(oneSlot, { inFlight: 1 })],
    ['the Worker drains', candidateOf(draining)],
    ['the Worker is full and draining', candidateOf(draining, { inFlight: 1 })],
  ])('keeps its authority when %s', async (_name, candidate) => {
    expect(await authorityDuring(snapshotOf({ candidates: [candidate] }))).toEqual({ ok: true });
  });

  const running = candidateOf(draining, { inFlight: 1 });
  const withdrawals: ReadonlyArray<
    readonly [string, Partial<WorkerEligibilitySnapshot>, WorkerRefusal]
  > = [
    [
      'the grant is revoked',
      { grant: { ...grant, revoked: true } },
      { outcome: 'revoked', reason: 'grant_revoked' },
    ],
    [
      'local permission is disabled',
      { candidates: [{ ...running, localPermission: 'disabled' }] },
      { outcome: 'revoked', reason: 'local_permission_disabled' },
    ],
    [
      'the grant moves to another scope',
      { grant: { ...grant, scope: 'scope-other' } },
      { outcome: 'revoked', reason: 'grant_scope_mismatch' },
    ],
    [
      'the connection revision changes',
      { connections: [{ ...connections[0], revision: 8 }, connections[1]] },
      { outcome: 'changed', reason: 'connection_revision_changed' },
    ],
    [
      'the connection is revoked',
      { connections: [{ ...connections[0], status: 'revoked' }, connections[1]] },
      { outcome: 'revoked', reason: 'connection_revoked' },
    ],
    [
      'the registration is superseded',
      { candidates: [candidateOf(recordWith({ lifecycle: 'superseded' }))] },
      { outcome: 'changed', reason: 'generation_changed' },
    ],
  ];

  test.each(withdrawals)('is refused when %s', async (_name, later, expected) => {
    const check = await authorityDuring(snapshotOf({ candidates: [running], ...later }));
    expect(check).toEqual({ ok: false, ...expected });
  });
});

describe('a caller that changes its own objects after dispatch', () => {
  test('cannot change what the running adapter is re-authorized for', async () => {
    const mock = createMockAdapter();
    const hold = mock.holdStart();
    const mutableRequest: {
      -readonly [Key in keyof WorkerActivityRequest]: WorkerActivityRequest[Key];
    } = { ...request };
    const selected = { workerId: 'worker-weft-1', registrationId: 'registration-1', generation: 3 };
    const dispatching = dispatchWorkerActivity({
      adapter: mock.adapter,
      request: mutableRequest,
      attempt,
      selected,
      readSnapshot: () => snapshotOf(),
      signal: new AbortController().signal,
    });
    mutableRequest.activity = 'refundCard';
    selected.generation = 9;
    expect(mock.contexts[0]!.currentAuthority()).toEqual({ ok: true });
    hold.release();
    expect(await dispatching).toEqual({ dispatched: true });
  });
});

describe('recheckWorkerCandidate', () => {
  test('passes only for the selected registration and generation', () => {
    const selected = { workerId: 'worker-weft-1', registrationId: 'registration-1', generation: 3 };
    expect(recheckWorkerCandidate(request, selected, snapshotOf())).toEqual({ ok: true });
    for (const wrong of [
      { ...selected, workerId: 'worker-other' },
      { ...selected, registrationId: 'registration-2' },
      { ...selected, generation: 2 },
    ]) {
      expect(recheckWorkerCandidate(request, wrong, snapshotOf())).toEqual({
        ok: false,
        outcome: 'changed',
        reason: 'registration_missing',
      });
    }
  });
});
