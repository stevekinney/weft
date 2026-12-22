import { describe, expect, it } from 'bun:test';

import { MemoryStorage } from '../../embedded/storage/src/index.ts';
import { waitUntil } from '../../../test-support/embedded/testing/src/wait-until.ts';
import {
  Engine,
  ENGINE_WAIT_FOR_PARKED_WORKFLOW_FOR_TESTING,
  ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING,
} from '../engine.ts';
import { activity, workflow, type AnyWorkflowDefinition } from '../types.ts';

const HOUR = 3_600_000;
const TERMINAL_CLEANUP_DELAY = 60_000;

/** A clock the test moves by hand, so a due time is an exact number and never a race. */
function createClock(start = 1_700_000_000_000) {
  let now = start;
  return {
    now: () => now,
    set(value: number) {
      now = value;
    },
  };
}

const sleeper = workflow({ name: 'sleeper' }).execute(async function* (ctx) {
  yield* ctx.sleep('1h');
  return 'awake';
});

const signaller = workflow({ name: 'signaller' }).execute(async function* (ctx) {
  return yield* ctx.waitForSignal<string>('go');
});

const conditionWaiter = workflow({ name: 'conditionWaiter' }).execute(async function* (ctx) {
  const met = yield* ctx.waitUntil(() => false, '1h');
  return met ? 'met' : 'timed-out';
});

/** A signal wait bounded by a sleep, the usual way to put a timeout on `waitForSignal`. */
const approvalOrTimeout = workflow({ name: 'approvalOrTimeout' }).execute(async function* (ctx) {
  const approval = yield* ctx.race([ctx.waitForSignal<string>('approval'), ctx.sleep('1h')]);
  const outcome = approval === undefined ? 'timed-out' : `approved ${approval}`;
  // Park again with nothing due, so a stale race timer would show in `nextDueAt()`.
  const after = yield* ctx.waitForSignal<string>('after');
  return { outcome, after };
});

const ticker = workflow({ name: 'ticker' }).execute(async function* () {
  yield* [];
  return 'tick';
});

const retained = workflow({ name: 'retained', retention: { completed: '1h' } }).execute(
  async function* () {
    yield* [];
    return 'kept';
  },
);

function createRetrier() {
  let attempts = 0;
  const flaky = activity({
    name: 'flaky',
    retry: { maxAttempts: 2, initialBackoff: HOUR, backoffMultiplier: 1, maxBackoff: HOUR },
    execute: async (input: string) => {
      attempts += 1;
      if (attempts < 2) throw new Error('transient');
      return `recovered ${input}`;
    },
  });
  const retrier = workflow({ name: 'retrier' })
    .activities({ flaky })
    .execute(async function* (ctx, input: string) {
      return yield* ctx.run(flaky, input);
    });
  return { retrier, attempts: () => attempts };
}

async function createManualEngine<TWorkflows extends Record<string, AnyWorkflowDefinition>>(
  clock: ReturnType<typeof createClock>,
  workflows: TWorkflows,
) {
  const storage = new MemoryStorage();
  const engine = await Engine.create({
    storage,
    backgroundTasks: 'manual',
    startScheduler: false,
    getNow: clock.now,
    workflows,
  });
  return {
    engine,
    storage,
    async [Symbol.asyncDispose]() {
      await engine[Symbol.asyncDispose]();
      storage[Symbol.dispose]();
    },
  };
}

/** Maintenance at `time`, with the engine's clock moved there first, as an alarm firing then would. */
async function maintainAt(
  engine: { runMaintenance(now?: number): Promise<void> },
  clock: ReturnType<typeof createClock>,
  time: number,
): Promise<void> {
  clock.set(time);
  await engine.runMaintenance(time);
}

async function statusOf(engine: Pick<Engine, 'get'>, id: string): Promise<string | undefined> {
  const state = await engine.get(id);
  return state?.status;
}

async function runCount(
  engine: Pick<Engine, 'list'>,
  filter: Parameters<Engine['list']>[0],
): Promise<number> {
  const page = await engine.list(filter);
  return page.items.length;
}

/** The ids of the durable timers in `storage`, from their index keys. */
async function storedTimerIds(storage: MemoryStorage): Promise<string[]> {
  const keys = await Array.fromAsync(storage.keys('timer-idx:'));
  return keys.map((key) => key.slice('timer-idx:'.length));
}

/** Wait until the engine reports `expected`, which a run needs a few turns to write. */
async function waitForDueAt(
  engine: { nextDueAt(): Promise<number | undefined> },
  expected: number | undefined,
): Promise<void> {
  await waitUntil(async () => (await engine.nextDueAt()) === expected, {
    message: `nextDueAt() to report ${expected}`,
  });
}

describe('engine.nextDueAt()', () => {
  it('reports a fixed claim renewal deadline for a manual workflow-lease owner parked on an unbounded signal', async () => {
    const clock = createClock();
    using storage = new MemoryStorage();
    await using engine = await Engine.create({
      storage,
      ownership: 'workflow-lease',
      backgroundTasks: 'manual',
      startScheduler: false,
      getNow: clock.now,
      workflowClaimTtl: '3s',
      workflowClaimRenewInterval: '1s',
      workflows: { signaller },
    });
    expect(await engine.nextDueAt()).toBeUndefined();

    const startedAt = clock.now();
    const handle = await engine.start('signaller', undefined);
    await engine[ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING](handle.id);
    expect(await engine.nextDueAt()).toBe(startedAt + 1_000);

    clock.set(startedAt + 500);
    expect(await engine.nextDueAt()).toBe(startedAt + 1_000);
    await maintainAt(engine, clock, startedAt + 1_000);
    expect(await engine.nextDueAt()).toBe(startedAt + 2_000);

    // An early alarm still renews. The renewal clock is getNow(), not the scheduler's tick argument.
    clock.set(startedAt + 1_250);
    await engine.runMaintenance(startedAt + 1_500);
    expect(await engine.nextDueAt()).toBe(startedAt + 2_250);
    clock.set(startedAt + 2_500);
    expect(await engine.nextDueAt()).toBe(startedAt + 2_250);
    await engine.runMaintenance();
    expect(await engine.nextDueAt()).toBe(startedAt + 3_500);

    await engine.signal(handle.id, 'go', 'payload');
    expect(await handle.result()).toBe('payload');
    expect(await engine.nextDueAt()).toBe(clock.now() + TERMINAL_CLEANUP_DELAY);
  });

  it('keeps an earlier execution deadline ahead of claim renewal and removes the renewal when the claim ends', async () => {
    const clock = createClock();
    using storage = new MemoryStorage();
    await using engine = await Engine.create({
      storage,
      ownership: 'workflow-lease',
      backgroundTasks: 'manual',
      startScheduler: false,
      getNow: clock.now,
      workflowClaimTtl: '3s',
      workflowClaimRenewInterval: '1s',
      workflows: { signaller },
    });
    const startedAt = clock.now();
    const handle = await engine.start('signaller', undefined, { executionTimeout: 500 });
    await engine[ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING](handle.id);
    expect(await engine.nextDueAt()).toBe(startedAt + 500);
    await maintainAt(engine, clock, startedAt + 500);
    await waitUntil(async () => (await statusOf(engine, handle.id)) === 'timed-out', {
      message: 'the claimed signal wait to time out',
    });
    await waitForDueAt(engine, undefined);
  });

  it('renews through host alarms across the original claim expiry and polls a signal buffered by another engine', async () => {
    const clock = createClock();
    using storage = new MemoryStorage();
    const options = {
      storage,
      ownership: 'workflow-lease',
      backgroundTasks: 'manual',
      startScheduler: false,
      getNow: clock.now,
      workflowClaimTtl: '3s',
      workflowClaimRenewInterval: '1s',
      workflows: { signaller },
    } as const;
    await using owner = await Engine.create(options);
    await using other = await Engine.create(options);
    const handle = await owner.start('signaller', undefined);
    await owner[ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING](handle.id);
    const startedAt = clock.now();

    for (const elapsed of [1_000, 2_000, 3_000, 4_000, 5_000, 6_000]) {
      const dueAt = await owner.nextDueAt();
      expect(dueAt).toBe(startedAt + elapsed);
      await maintainAt(owner, clock, dueAt!);
      await other.runMaintenance();
      expect(await statusOf(owner, handle.id)).toBe('running');
      expect(await other.nextDueAt()).toBeUndefined();
    }

    await other.signal(handle.id, 'go', 'from another engine');
    expect(await statusOf(owner, handle.id)).toBe('running');
    const signalPollAt = await owner.nextDueAt();
    expect(signalPollAt).toBe(clock.now() + 1_000);
    await maintainAt(owner, clock, signalPollAt!);
    expect(await handle.result()).toBe('from another engine');
    expect(await other.nextDueAt()).toBe(clock.now() + TERMINAL_CLEANUP_DELAY);
  });

  it.each(['released', 'expired'] as const)(
    'wakes a successor to consume a buffered signal after the skipped claim is %s',
    async (handoff) => {
      const clock = createClock();
      using storage = new MemoryStorage();
      const options = {
        storage,
        ownership: 'workflow-lease',
        backgroundTasks: 'manual',
        startScheduler: false,
        getNow: clock.now,
        workflowClaimTtl: '3s',
        workflowClaimRenewInterval: '1s',
        workflows: { signaller },
      } as const;
      await using owner = await Engine.create(options);
      const handle = await owner.start('signaller', undefined);
      await owner[ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING](handle.id);
      const startedAt = clock.now();
      await using successor = await Engine.create(options);
      const reclaimAt = await successor.nextDueAt();
      expect(reclaimAt).toBeDefined();
      expect(reclaimAt).toBeGreaterThan(startedAt + 3_000);
      clock.set(startedAt + 100);
      expect(await successor.nextDueAt()).toBe(reclaimAt);
      expect(await owner.nextDueAt()).toBe(startedAt + 1_000);
      await successor.signal(handle.id, 'go', 'buffered before handoff');
      expect(await statusOf(successor, handle.id)).toBe('running');
      if (handoff === 'released') {
        await owner[Symbol.asyncDispose]();
        expect(await successor.nextDueAt()).toBe(clock.now());
      } else {
        clock.set(reclaimAt! - 1);
        await successor.runMaintenance();
        expect(await statusOf(successor, handle.id)).toBe('running');
        expect(await successor.nextDueAt()).toBe(reclaimAt);
        clock.set(reclaimAt!);
      }
      await successor.runMaintenance();
      expect(await successor.getHandle(handle.id).result()).toBe('buffered before handoff');
      expect(await successor.nextDueAt()).toBe(clock.now() + TERMINAL_CLEANUP_DELAY);
      clock.set(clock.now() + TERMINAL_CLEANUP_DELAY);
      await successor.runMaintenance();
      await waitForDueAt(successor, undefined);
    },
  );

  it('refreshes a skipped owner deadline without delaying earlier timers and retires terminal candidates', async () => {
    const clock = createClock();
    using storage = new MemoryStorage();
    const options = {
      storage,
      ownership: 'workflow-lease',
      backgroundTasks: 'manual',
      startScheduler: false,
      getNow: clock.now,
      workflowClaimTtl: '3s',
      workflowClaimRenewInterval: '1s',
      workflows: { signaller, ticker },
    } as const;
    await using owner = await Engine.create(options);
    const handle = await owner.start('signaller', undefined);
    await owner[ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING](handle.id);
    await using successor = await Engine.create(options);
    const first = await successor.nextDueAt();
    clock.set(clock.now() + 1_000);
    await owner.runMaintenance();
    const renewed = await successor.nextDueAt();
    expect(renewed).toBe(first! + 1_000);
    const earlier = clock.now() + 500;
    const delayed = await successor.start('ticker', undefined, { startAt: earlier });
    expect(await successor.nextDueAt()).toBe(earlier);
    await maintainAt(successor, clock, earlier);
    expect(await delayed.result()).toBe('tick');
    expect(await successor.nextDueAt()).toBe(renewed);
    await owner.signal(handle.id, 'go', 'ended with owner');
    expect(await handle.result()).toBe('ended with owner');
    expect(await successor.nextDueAt()).toBe(clock.now() + TERMINAL_CLEANUP_DELAY);
    await maintainAt(successor, clock, clock.now() + TERMINAL_CLEANUP_DELAY);
    await waitForDueAt(successor, undefined);
  });

  it('drops a closed owner alarm and schedules a fresh claim deadline after restart', async () => {
    const clock = createClock();
    using storage = new MemoryStorage();
    const options = {
      storage,
      ownership: 'workflow-lease',
      backgroundTasks: 'manual',
      startScheduler: false,
      getNow: clock.now,
      workflowClaimTtl: '3s',
      workflowClaimRenewInterval: '1s',
      workflows: { signaller },
    } as const;
    const previous = await Engine.create(options);
    const { id } = await previous.start('signaller', undefined);
    await previous[ENGINE_WAIT_FOR_PARKED_WORKFLOW_FOR_TESTING](id);
    expect(await previous.nextDueAt()).toBe(clock.now() + 1_000);
    await previous[Symbol.asyncDispose]();
    expect(await previous.nextDueAt()).toBeUndefined();

    clock.set(clock.now() + 500);
    await using restarted = await Engine.create(options);
    expect(await restarted.get(id)).toMatchObject({ status: 'running' });
    // The first alarm is due now while recovery drives the run back to its durable wait.
    expect(await restarted.nextDueAt()).toBeLessThanOrEqual(clock.now());
    await restarted.runMaintenance();
    await waitForDueAt(restarted, clock.now() + 1_000);
    expect(await restarted.nextDueAt()).toBe(clock.now() + 1_000);
    const recovered = await restarted.resume(id);
    await restarted.signal(id, 'go', 'after restart');
    expect(await recovered.result()).toBe('after restart');
    expect(await restarted.nextDueAt()).toBe(clock.now() + TERMINAL_CLEANUP_DELAY);
    await maintainAt(restarted, clock, clock.now() + TERMINAL_CLEANUP_DELAY);
    expect(await restarted.nextDueAt()).toBeUndefined();
  });

  it('is undefined when idle, due while a start has not written its timer, then the timer, then undefined again', async () => {
    const clock = createClock();
    await using host = await createManualEngine(clock, { sleeper });
    const { engine } = host;
    expect(await engine.nextDueAt()).toBeUndefined();

    const start = clock.now();
    await engine.start('sleeper', undefined);
    // No wait: the run's first turn has not written its timer, so the answer must not be
    // `undefined`, which would tell a host to delete its alarm and strand the run.
    expect(await engine.nextDueAt()).toBeLessThanOrEqual(start);

    await waitForDueAt(engine, start + HOUR);
    await maintainAt(engine, clock, start + HOUR);
    await waitUntil(async () => (await runCount(engine, { status: ['completed'] })) === 1, {
      message: 'the sleeper to complete',
    });

    expect(await engine.nextDueAt()).toBeUndefined();
  });

  it('reports the deferred terminal cleanup of a run something awaited, due a minute after it ends', async () => {
    const clock = createClock();
    await using host = await createManualEngine(clock, { signaller });
    const { engine } = host;
    const handle = await engine.start('signaller', undefined);
    await waitForDueAt(engine, undefined);
    await engine.signal(handle.id, 'go', 'payload');
    expect(await handle.result()).toBe('payload');

    const cleanupAt = clock.now() + TERMINAL_CLEANUP_DELAY;
    expect(await engine.nextDueAt()).toBe(cleanupAt);
    await maintainAt(engine, clock, cleanupAt);
    expect(await engine.nextDueAt()).toBeUndefined();
  });

  it('is due now while an activity runs ahead of a sleep, and reports the sleep once it is written', async () => {
    const clock = createClock();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const slow = activity({
      name: 'slow',
      idempotent: true,
      execute: async () => {
        started.resolve();
        await release.promise;
        return 'done';
      },
    });
    const worker = workflow({ name: 'worker' })
      .activities({ slow })
      .execute(async function* (ctx) {
        yield* ctx.run(slow, undefined);
        yield* ctx.sleep('1h');
        return 'finished';
      });
    await using host = await createManualEngine(clock, { worker });
    const { engine } = host;
    const start = clock.now();
    await engine.start('worker', undefined);
    await started.promise;
    // The activity is still running, so nothing durable says when the run next needs the host.
    expect(await engine.nextDueAt()).toBe(start);

    release.resolve();
    await waitForDueAt(engine, start + HOUR);
  });

  it('is due now while an activity races a signal wait, and reports the sleep once the activity wins', async () => {
    const clock = createClock();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const slow = activity({
      name: 'slow',
      idempotent: true,
      execute: async () => {
        started.resolve();
        await release.promise;
        return 'done';
      },
    });
    const racer = workflow({ name: 'racer' })
      .activities({ slow })
      .execute(async function* (ctx) {
        yield* ctx.race([ctx.run(slow, undefined), ctx.waitForSignal<string>('stop')]);
        yield* ctx.sleep('1h');
        return 'finished';
      });
    await using host = await createManualEngine(clock, { racer });
    const { engine } = host;
    const start = clock.now();
    const handle = await engine.start('racer', undefined);
    await started.promise;
    await engine[ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING](handle.id);
    // The signal branch has registered its waiter, but the activity branch is still running: a
    // host that deleted its alarm now would never wake for the sleep the activity leads to.
    expect(await engine.nextDueAt()).toBe(start);

    release.resolve();
    await waitForDueAt(engine, start + HOUR);
  });

  it('reports the sleep a signal wait races, and runMaintenance() at that time settles the race through it', async () => {
    const clock = createClock();
    await using host = await createManualEngine(clock, { approvalOrTimeout });
    const { engine } = host;
    const start = clock.now();
    const handle = await engine.start('approvalOrTimeout', undefined);
    await engine[ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING](handle.id);
    // The signal branch is waiting; until the sleep's timer is stored, the answer must not be
    // `undefined`, which would tell a host to delete its alarm and lose the timeout.
    expect(await engine.nextDueAt()).toBeDefined();
    await waitForDueAt(engine, start + HOUR);
    expect(await storedTimerIds(host.storage)).toHaveLength(1);

    await maintainAt(engine, clock, start + HOUR - 1);
    expect(await statusOf(engine, handle.id)).toBe('running');

    await maintainAt(engine, clock, start + HOUR);
    await waitForDueAt(engine, undefined);
    await engine.signal(handle.id, 'after', 'done');
    expect(await handle.result()).toEqual({ outcome: 'timed-out', after: 'done' });
  });

  it('drops the race timer when the signal wins, so nothing is due and no stale wake-up fires', async () => {
    const clock = createClock();
    await using host = await createManualEngine(clock, { approvalOrTimeout });
    const { engine, storage } = host;
    const start = clock.now();
    const handle = await engine.start('approvalOrTimeout', undefined);
    await waitForDueAt(engine, start + HOUR);

    await engine.signal(handle.id, 'approval', 'yes');
    await waitForDueAt(engine, undefined);
    expect(await storedTimerIds(storage)).toEqual([]);

    // Were the timer still stored, this would fire it into the run's next wait.
    await maintainAt(engine, clock, start + HOUR);
    expect(await statusOf(engine, handle.id)).toBe('running');
    await engine.signal(handle.id, 'after', 'done');
    expect(await handle.result()).toEqual({ outcome: 'approved yes', after: 'done' });
  });

  it('keeps the race timer across an eviction while the run is parked', async () => {
    const clock = createClock();
    using storage = new MemoryStorage();
    const options = {
      storage,
      backgroundTasks: 'manual',
      startScheduler: false,
      getNow: clock.now,
      workflows: { approvalOrTimeout },
    } as const;
    const start = clock.now();
    const evicted = await Engine.create(options);
    const { id } = await evicted.start('approvalOrTimeout', undefined);
    await waitForDueAt(evicted, start + HOUR);
    await evicted[Symbol.asyncDispose]();
    expect(await storedTimerIds(storage)).toHaveLength(1);

    // The object comes back half an hour later: the timeout is still due at the original deadline.
    clock.set(start + HOUR / 2);
    await using recovered = await Engine.create(options);
    await waitForDueAt(recovered, start + HOUR);
    expect(await storedTimerIds(storage)).toHaveLength(1);
    await maintainAt(recovered, clock, start + HOUR);
    await waitForDueAt(recovered, undefined);
    await recovered.signal(id, 'after', 'done');
    await waitUntil(async () => (await statusOf(recovered, id)) === 'completed', {
      message: 'the recovered run to complete through its race timeout',
    });
    const state = await recovered.get(id);
    expect(state?.result).toEqual({ outcome: 'timed-out', after: 'done' });
  });

  it('reports a workflow timer, and runMaintenance() at that time wakes the run', async () => {
    const clock = createClock();
    await using host = await createManualEngine(clock, { sleeper });
    const { engine } = host;
    const start = clock.now();
    const handle = await engine.start('sleeper', undefined);
    await waitForDueAt(engine, start + HOUR);

    await maintainAt(engine, clock, start + HOUR - 1);
    expect(await statusOf(engine, handle.id)).toBe('running');

    await maintainAt(engine, clock, start + HOUR);
    expect(await handle.result()).toBe('awake');
  });

  it('reports the execution deadline of a run parked on a signal, and runMaintenance() times it out', async () => {
    const clock = createClock();
    await using host = await createManualEngine(clock, { signaller });
    const { engine } = host;
    const start = clock.now();
    const handle = await engine.start('signaller', undefined, { executionTimeout: '1h' });
    await waitForDueAt(engine, start + HOUR);

    await maintainAt(engine, clock, start + HOUR);
    await waitUntil(async () => (await statusOf(engine, handle.id)) === 'timed-out', {
      message: 'the signal wait to time out at its deadline',
    });
  });

  it('reports the deadline of a condition wait with a timeout, and runMaintenance() times it out', async () => {
    const clock = createClock();
    await using host = await createManualEngine(clock, { conditionWaiter });
    const { engine } = host;
    const start = clock.now();
    const handle = await engine.start('conditionWaiter', undefined);
    await waitForDueAt(engine, start + HOUR);
    expect(await statusOf(engine, handle.id)).toBe('running');

    await maintainAt(engine, clock, start + HOUR);
    expect(await handle.result()).toBe('timed-out');
  });

  it('reports a parked signal wait with no timeout as having nothing due', async () => {
    const clock = createClock();
    await using host = await createManualEngine(clock, { signaller });
    const { engine } = host;
    await engine.start('signaller', undefined);
    await waitForDueAt(engine, undefined);
  });

  it('reports an active schedule with no open run at its next fire, and runMaintenance() starts the run', async () => {
    const clock = createClock();
    await using host = await createManualEngine(clock, { ticker });
    const { engine } = host;
    const schedule = await engine.schedule('ticker', null, { every: '1h' });
    const schedules = await engine.listSchedules({ status: 'active' });
    const nextFireAt = clock.now() + HOUR;
    expect(schedules.items[0]?.nextFireAt).toBe(nextFireAt);
    expect(await engine.nextDueAt()).toBe(nextFireAt);

    await maintainAt(engine, clock, nextFireAt);
    await waitUntil(async () => (await runCount(engine, { type: 'ticker' })) > 0, {
      message: `the schedule ${schedule.id} to start a run`,
    });
  });

  it('reports a delayed start at its start time, and runMaintenance() starts the run', async () => {
    const clock = createClock();
    await using host = await createManualEngine(clock, { ticker });
    const { engine } = host;
    const start = clock.now();
    const handle = await engine.start('ticker', null, { startAfter: '1h' });
    expect(await engine.nextDueAt()).toBe(start + HOUR);
    expect(await statusOf(engine, handle.id)).toBe('pending');

    await maintainAt(engine, clock, start + HOUR);
    expect(await handle.result()).toBe('tick');
  });

  it('reports a retry backoff at its wake time, and runMaintenance() runs the next attempt', async () => {
    const clock = createClock();
    const { retrier, attempts } = createRetrier();
    await using host = await createManualEngine(clock, { retrier });
    const { engine } = host;
    const start = clock.now();
    const handle = await engine.start('retrier', 'x');
    await waitForDueAt(engine, start + HOUR);
    expect(attempts()).toBe(1);

    await maintainAt(engine, clock, start + HOUR);
    expect(await handle.result()).toBe('recovered x');
    expect(attempts()).toBe(2);
  });

  it('reports a retention sweep at the deadline of a retained run, and runMaintenance() purges it', async () => {
    const clock = createClock();
    await using host = await createManualEngine(clock, { retained });
    const { engine } = host;
    const start = clock.now();
    const handle = await engine.start('retained', undefined);
    expect(await handle.result()).toBe('kept');
    const completedAt = start;
    expect(await statusOf(engine, handle.id)).toBe('completed');

    expect(await engine.nextDueAt()).toBe(completedAt + HOUR);

    await maintainAt(engine, clock, completedAt + HOUR - 1);
    expect(await engine.get(handle.id)).not.toBeNull();
    await maintainAt(engine, clock, completedAt + HOUR);
    expect(await engine.get(handle.id)).toBeNull();
    expect(await engine.nextDueAt()).toBeUndefined();
  });

  it('reports no retention due for a terminal run no policy covers', async () => {
    const clock = createClock();
    await using host = await createManualEngine(clock, { ticker, retained });
    const { engine } = host;
    // `ticker` has no retention window, and `retained` has one, so the sweep runs but covers
    // nothing here: a deadline from the oldest run alone would sit in the past forever.
    const handle = await engine.start('ticker', null);
    expect(await handle.result()).toBe('tick');
    await maintainAt(engine, clock, clock.now() + TERMINAL_CLEANUP_DELAY);
    expect(await engine.nextDueAt()).toBeUndefined();
    await maintainAt(engine, clock, clock.now() + 24 * HOUR);
    expect(await engine.nextDueAt()).toBeUndefined();
  });

  it('skips a malformed timer key, which the next tick removes', async () => {
    const clock = createClock();
    await using host = await createManualEngine(clock, { sleeper });
    const { engine, storage } = host;
    await storage.put('wf-deadline:not-a-time:broken', new Uint8Array([0]));
    expect(await engine.nextDueAt()).toBeUndefined();
  });
});
