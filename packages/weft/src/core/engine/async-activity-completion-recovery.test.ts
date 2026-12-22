import { describe, expect, it, mock, spyOn } from 'bun:test';

import { MemoryStorage } from '../../embedded/storage/src/index.ts';
import { waitForCondition } from '../../../test-support/embedded/testing/src/fake-timers.ts';
import {
  rejectionOf,
  throwingRejectionOf,
} from '../../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { KEYS } from '../../storage/keys.ts';
import { nextAsyncPendingToken } from '../../testing/async-activity.test-support.ts';
import { encode } from '../codec.ts';
import { Engine } from '../engine.ts';
import type { ActivityContext, WorkflowContext } from '../types.ts';
import { activity, workflow } from '../types.ts';
import { UpstreamHttpError } from '../upstream-http-failure.ts';
import {
  AsyncActivityDeferral,
  AsyncActivityTokenNotFoundError,
  parkDeferredAsyncActivity,
} from './async-activity-completion.ts';
import {
  buildAsyncActivityResolutionWrite,
  recoverPendingAsyncActivities,
  takePendingAsyncActivityResolution,
} from './async-activity-records.ts';
import { getInternals } from './internals.ts';

const awaitCallback = activity({
  name: 'awaitCallback',
  execute: (_input: void, context?: ActivityContext): unknown => context!.completeAsync(),
});

describe('async activity completion recovery buffering', () => {
  it('buffers a completion delivered after token recovery but before generator adoption', async () => {
    await using storage = new MemoryStorage();

    const orderWorkflow = workflow({ name: 'early-complete-order' })
      .activities({ awaitCallback })
      .execute(async function* (ctx: WorkflowContext) {
        const approval = yield* ctx.run(awaitCallback);
        return { approval };
      });

    let workflowId: string;
    let token: string;
    {
      const firstEngine = new Engine({ storage });
      firstEngine.register(orderWorkflow);
      const tokenPromise = nextAsyncPendingToken(firstEngine);
      const handle = await firstEngine.start('early-complete-order', null);
      workflowId = handle.id;
      token = await tokenPromise;
      firstEngine[Symbol.dispose]();
    }

    const recoveredEngine = new Engine({ storage });
    recoveredEngine.register(orderWorkflow);
    await recoverPendingAsyncActivities(getInternals(recoveredEngine));
    await recoveredEngine.completeAsyncActivity(token, { decision: 'arrived-before-adoption' });

    await recoveredEngine.recoverAll();
    const handle = recoveredEngine.getHandle(workflowId);
    expect(await handle.result()).toEqual({
      approval: { decision: 'arrived-before-adoption' },
    });

    recoveredEngine[Symbol.dispose]();
  });

  it('buffers a failure delivered after token recovery but before generator adoption', async () => {
    await using storage = new MemoryStorage();

    const orderWorkflow = workflow({ name: 'early-fail-order' })
      .activities({ awaitCallback })
      .execute(async function* (ctx: WorkflowContext) {
        try {
          yield* ctx.run(awaitCallback);
          return 'should-not-reach';
        } catch (error) {
          return `caught:${(error as Error).message}`;
        }
      });

    let workflowId: string;
    let token: string;
    {
      const firstEngine = new Engine({ storage });
      firstEngine.register(orderWorkflow);
      const tokenPromise = nextAsyncPendingToken(firstEngine);
      const handle = await firstEngine.start('early-fail-order', null);
      workflowId = handle.id;
      token = await tokenPromise;
      firstEngine[Symbol.dispose]();
    }

    const recoveredEngine = new Engine({ storage });
    recoveredEngine.register(orderWorkflow);
    await recoverPendingAsyncActivities(getInternals(recoveredEngine));
    await recoveredEngine.failAsyncActivity(token, new Error('arrived-before-adoption'));

    await recoveredEngine.recoverAll();
    const handle = recoveredEngine.getHandle(workflowId);
    expect(await handle.result()).toBe('caught:arrived-before-adoption');

    recoveredEngine[Symbol.dispose]();
  });

  it('retains typed upstream facts after an acknowledged failure and a second restart', async () => {
    await using storage = new MemoryStorage();
    const deferredWorkflow = workflow({ name: 'upstream-deferred-failure' })
      .activities({ awaitCallback })
      .execute(async function* (ctx: WorkflowContext) {
        yield* ctx.run(awaitCallback);
      });
    const first = new Engine({ storage });
    first.register(deferredWorkflow);
    const tokenPromise = nextAsyncPendingToken(first);
    const handle = await first.start('upstream-deferred-failure', null);
    const token = await tokenPromise;
    first[Symbol.dispose]();

    const acknowledging = new Engine({ storage });
    acknowledging.register(deferredWorkflow);
    await recoverPendingAsyncActivities(getInternals(acknowledging));
    const failure = new UpstreamHttpError({ source: 'github', status: 503 }, 'GitHub unavailable');
    await acknowledging.failAsyncActivity(token, failure);
    Object.assign(failure.upstreamFailure, { status: 500 });
    acknowledging[Symbol.dispose]();

    using recovered = new Engine({ storage });
    recovered.register(deferredWorkflow);
    await recovered.recoverAll();
    expect(await throwingRejectionOf(recovered.getHandle(handle.id).result())).toThrow(
      'GitHub unavailable',
    );
    expect(await recovered.get(handle.id)).toMatchObject({
      status: 'failed',
      upstreamFailure: { source: 'github', status: 503 },
    });
  });

  it('fails closed on legacy persisted resolutions without run identity', async () => {
    await using storage = new MemoryStorage();
    await storage.put(
      KEYS.asyncActivityResolution('workflow-1', 'token-1'),
      encode({
        version: 1,
        kind: 'resolution',
        token: 'token-1',
        workflowId: 'workflow-1',
        outcome: { status: 'cancelled', error: 'not-a-real-outcome' },
      }),
    );

    const engine = new Engine({ storage });
    expect(await throwingRejectionOf(recoverPendingAsyncActivities(getInternals(engine)))).toThrow(
      'legacy async-activity resolution record without run identity',
    );

    engine[Symbol.dispose]();
  });

  it('recovers a pending activity and a resolution recorded before runs carried an identity', async () => {
    await using storage = new MemoryStorage();
    await storage.put(
      KEYS.asyncActivity('legacy-run', 'legacy-token'),
      encode({
        version: 1,
        token: 'legacy-token',
        workflowId: 'legacy-run',
        activityName: 'awaitCallback',
        operationId: 'legacy-operation',
        step: 0,
        attempt: 1,
        createdAt: 1_000,
      }),
    );
    await storage.put(
      KEYS.asyncActivityResolution('legacy-resolved-run', 'legacy-resolved-token'),
      encode({
        version: 2,
        kind: 'resolution',
        token: 'legacy-resolved-token',
        workflowId: 'legacy-resolved-run',
        operationId: 'legacy-resolved-operation',
        outcome: { status: 'completed', value: 'acknowledged' },
      }),
    );

    const engine = new Engine({ storage });
    const internals = getInternals(engine);
    await recoverPendingAsyncActivities(internals);

    expect(internals.pendingAsyncActivities.get('legacy-token')).toEqual({
      token: 'legacy-token',
      workflowId: 'legacy-run',
      activityName: 'awaitCallback',
      operationId: 'legacy-operation',
      step: 0,
      attempt: 1,
      createdAt: 1_000,
    });
    expect(
      takePendingAsyncActivityResolution(internals, 'legacy-resolved-run', 'legacy-resolved-token'),
    ).toMatchObject({
      token: 'legacy-resolved-token',
      operationId: 'legacy-resolved-operation',
      outcome: { status: 'completed', value: 'acknowledged' },
    });

    // Completing the identity-less pending activity buffers its resolution for the replay that
    // re-parks on the token, as for any recovered activity, and records none for a run identity.
    await engine.completeAsyncActivity('legacy-token', 'done');
    expect(internals.pendingAsyncActivities.has('legacy-token')).toBe(false);
    expect(
      takePendingAsyncActivityResolution(internals, 'legacy-run', 'legacy-token'),
    ).not.toHaveProperty('workflowExecutionToken');

    engine[Symbol.dispose]();
  });

  it('skips persisted resolutions with an unsupported outcome status', async () => {
    await using storage = new MemoryStorage();
    await storage.put(
      KEYS.asyncActivityResolution('workflow-invalid-outcome', 'token-invalid'),
      encode({
        version: 2,
        kind: 'resolution',
        token: 'token-invalid',
        workflowId: 'workflow-invalid-outcome',
        operationId: 'operation-invalid',
        outcome: { status: 'cancelled', error: 'unsupported' },
      }),
    );

    const engine = new Engine({ storage });
    const internals = getInternals(engine);
    await recoverPendingAsyncActivities(internals);
    expect(internals.pendingAsyncActivities.size).toBe(0);
    engine[Symbol.dispose]();
  });

  it('recovers ordinary failures and drops malformed upstream facts without dropping the failure', async () => {
    await using storage = new MemoryStorage();
    for (const [token, outcome] of [
      ['plain', { status: 'failed', error: 'GitHub HTTP 503' }],
      [
        'invalid',
        {
          status: 'failed',
          error: 'failed',
          upstreamFailure: { source: 'github', status: 503, private: 'secret' },
        },
      ],
    ] as const) {
      await storage.put(
        KEYS.asyncActivityResolution('workflow', token),
        encode({
          version: 2,
          kind: 'resolution',
          token,
          workflowId: 'workflow',
          operationId: token,
          outcome,
        }),
      );
    }
    using engine = new Engine({ storage });
    const internals = getInternals(engine);
    await recoverPendingAsyncActivities(internals);
    for (const token of ['plain', 'invalid']) {
      const resolution = takePendingAsyncActivityResolution(internals, 'workflow', token);
      expect(resolution?.outcome.status).toBe('failed');
      expect(resolution?.outcome).not.toHaveProperty('upstreamFailure');
    }
  });

  it('drops a recovered acknowledgement whose persisted token belongs to a stale run', async () => {
    await using storage = new MemoryStorage();
    const workflowId = 'recovered-stale-resolution';
    const token = 'async-token';
    const write = buildAsyncActivityResolutionWrite(
      workflowId,
      token,
      { status: 'completed', value: 'stale' },
      'operation-reused',
      'old-run',
    );
    if (write.type !== 'put' || !(write.value instanceof Uint8Array)) {
      throw new Error('expected encoded resolution write');
    }
    await storage.put(write.key, write.value);

    const engine = new Engine({ storage });
    const internals = getInternals(engine);
    await recoverPendingAsyncActivities(internals);
    internals.durableInlineOperations.set(workflowId, {
      operationId: 'operation-reused',
      type: 'activity',
      workflowExecutionToken: 'successor-run',
    });
    const feedOperationResult = mock(() => {});
    const finalizeTimeline = mock(() => {});
    void parkDeferredAsyncActivity(
      internals,
      new AsyncActivityDeferral(token),
      {
        workflowId,
        activityName: 'awaitCallback',
        operationId: 'operation-reused',
        step: 0,
        attempt: 1,
      },
      { feedOperationResult, finalizeTimeline },
    );
    await Promise.resolve();

    expect(feedOperationResult).not.toHaveBeenCalled();
    expect(finalizeTimeline).not.toHaveBeenCalled();
    engine[Symbol.dispose]();
  });
  it('leaves an acknowledgement for a run another engine owns to that engine', async () => {
    await using storage = new MemoryStorage();
    const workflowId = 'owned-elsewhere';
    const token = 'foreign-token';
    const write = buildAsyncActivityResolutionWrite(
      workflowId,
      token,
      { status: 'completed', value: 'acknowledged' },
      'operation-1',
      'foreign-run',
    );
    if (write.type !== 'put' || !(write.value instanceof Uint8Array)) {
      throw new Error('expected encoded resolution write');
    }
    await storage.put(write.key, write.value);
    await storage.put(
      KEYS.asyncActivity(workflowId, token),
      encode({
        version: 1,
        token,
        workflowId,
        activityName: 'awaitCallback',
        operationId: 'operation-1',
        workflowExecutionToken: 'foreign-run',
        step: 0,
        attempt: 1,
        createdAt: 1_000,
      }),
    );

    // This engine holds no claim for the run, so replaying the acknowledgement into a parked
    // activity would drive a generation it does not own, and a completion arriving here is for
    // the engine that does own it.
    await using engine = await Engine.create({
      storage,
      ownership: 'workflow-lease',
      backgroundTasks: 'manual',
      recover: false,
    });
    const internals = getInternals(engine);
    await recoverPendingAsyncActivities(internals);
    const emitWarning = spyOn(process, 'emitWarning').mockImplementation(() => {});
    const feedOperationResult = mock(() => {});
    const finalizeTimeline = mock(() => {});
    try {
      // The parked activity never settles; the replay it would have driven is discarded instead.
      void parkDeferredAsyncActivity(
        internals,
        new AsyncActivityDeferral(token),
        {
          workflowId,
          activityName: 'awaitCallback',
          operationId: 'operation-1',
          step: 0,
          attempt: 1,
        },
        { feedOperationResult, finalizeTimeline },
      );
      await waitForCondition(() => emitWarning.mock.calls.length > 0, {
        label: 'the discarded wake is reported',
      });
    } finally {
      emitWarning.mockRestore();
    }

    expect(feedOperationResult).not.toHaveBeenCalled();
    expect(finalizeTimeline).not.toHaveBeenCalled();
    expect(await rejectionOf(engine.completeAsyncActivity(token, 'too late'))).toBeInstanceOf(
      AsyncActivityTokenNotFoundError,
    );
  });

  it('reloads only the requested workflow when scoped to a single id', async () => {
    // ADR 0002 reclaim-driven resume calls this with a workflowId so a takeover
    // pays for one workflow instead of a store-wide sweep. An unbounded scan
    // would still "work" for the reclaimed run, so the load-bearing assertion
    // is that the OTHER workflow's token is NOT pulled into memory.
    await using storage = new MemoryStorage();

    const scopedWorkflow = workflow({ name: 'scoped-recovery-order' })
      .activities({ awaitCallback })
      .execute(async function* (ctx: WorkflowContext) {
        const approval = yield* ctx.run(awaitCallback);
        return { approval };
      });

    let reclaimedWorkflowId: string;
    let reclaimedToken: string;
    let siblingToken: string;
    {
      const firstEngine = new Engine({ storage });
      firstEngine.register(scopedWorkflow);

      const reclaimedTokenPromise = nextAsyncPendingToken(firstEngine);
      const reclaimedHandle = await firstEngine.start('scoped-recovery-order', null);
      reclaimedWorkflowId = reclaimedHandle.id;
      reclaimedToken = await reclaimedTokenPromise;

      const siblingTokenPromise = nextAsyncPendingToken(firstEngine);
      await firstEngine.start('scoped-recovery-order', null);
      siblingToken = await siblingTokenPromise;

      firstEngine[Symbol.dispose]();
    }

    expect(reclaimedToken).not.toBe(siblingToken);

    const recoveredEngine = new Engine({ storage });
    recoveredEngine.register(scopedWorkflow);
    await recoverPendingAsyncActivities(getInternals(recoveredEngine), reclaimedWorkflowId);

    const pending = getInternals(recoveredEngine).pendingAsyncActivities;
    expect(pending.has(reclaimedToken)).toBe(true);
    expect(pending.has(siblingToken)).toBe(false);

    recoveredEngine[Symbol.dispose]();
  });
});
