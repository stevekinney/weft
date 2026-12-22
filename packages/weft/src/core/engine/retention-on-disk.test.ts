/**
 * Retention, per-type retention and checkpoint-history pruning on an on-disk Bun SQLite store,
 * with `backgroundTasks: 'manual'`, so the only sweep is the one `runMaintenance()` runs.
 *
 * The same rules are proven on in-memory stores in `retention.test.ts`,
 * `workflow-retention-deadline.test.ts` and `checkpoint-history-prune.test.ts`; this file proves
 * them against the durable store an operator runs.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { storageKeys } from '../../embedded/storage/src/index.ts';
import { BunSQLiteStorage } from '../../embedded/storage-bun-sqlite/src/index.ts';
import { waitUntil } from '../../../test-support/embedded/testing/src/wait-until.ts';
import { KEYS } from '../../storage/keys.ts';
import { Engine } from '../engine.ts';
import { activity, workflow } from '../types.ts';

const HOUR = 3_600_000;
const START = 1_800_000_000_000;

async function statusOf(engine: Engine, id: string): Promise<string | undefined> {
  const state = await engine.get(id);
  return state?.status;
}

function finishWith(result: string) {
  return async function* () {
    return result;
  };
}

describe('retention and maintenance on an on-disk store, backgroundTasks manual', () => {
  let directory: string;
  const disposables: Array<() => void> = [];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'weft-retention-'));
  });

  afterEach(() => {
    for (const dispose of disposables.splice(0).toReversed()) dispose();
    rmSync(directory, { recursive: true, force: true });
  });

  function openStorage(): BunSQLiteStorage {
    const storage = new BunSQLiteStorage(join(directory, 'weft.sqlite'));
    disposables.push(() => storage[Symbol.dispose]());
    return storage;
  }

  function track<T extends Engine>(engine: T): T {
    disposables.push(() => engine[Symbol.dispose]());
    return engine;
  }

  it('never purges a pending, running or parked run, however old, but purges a completed one', async () => {
    const storage = openStorage();
    const clock = { now: START };
    const release = Promise.withResolvers<string>();
    const insideActivity = Promise.withResolvers<void>();
    const engine = track(
      new Engine({
        storage,
        getNow: () => clock.now,
        backgroundTasks: 'manual',
        retention: { completed: 1, failed: 1, cancelled: 1, timedOut: 1 },
      }),
    );
    engine.register(workflow({ name: 'finishes' }).execute(finishWith('done')));
    engine.register(
      workflow({ name: 'running' }).execute(async function* (ctx) {
        return yield* ctx.run(async () => {
          insideActivity.resolve();
          return release.promise;
        });
      }),
    );
    engine.register(
      workflow({ name: 'parks-on-signal' }).execute(async function* (ctx) {
        return yield* ctx.waitForSignal('go');
      }),
    );
    engine.register(
      workflow({ name: 'parks-on-timer' }).execute(async function* (ctx) {
        yield* ctx.sleep(1000 * HOUR);
        return 'awake';
      }),
    );
    engine.register(workflow({ name: 'delayed' }).execute(finishWith('later')));

    const finishedHandle = await engine.start('finishes', null, { id: 'finished' });
    await finishedHandle.result();
    const runningHandle = await engine.start('running', null, { id: 'running' });
    await engine.start('parks-on-signal', null, { id: 'signal' });
    await engine.start('parks-on-timer', null, { id: 'timer' });
    await engine.start('delayed', null, { id: 'pending', startAfter: `${500 * HOUR}ms` });

    // Each run has reached the state this test names before the sweep: inside its activity, or
    // parked behind a checkpoint.
    await insideActivity.promise;
    for (const id of ['signal', 'timer']) {
      await waitUntil(
        async () => {
          const checkpoints = await engine.listCheckpoints(id);
          return checkpoints.length > 0;
        },
        { message: `${id} to park behind a checkpoint` },
      );
    }
    const survivors = ['running', 'signal', 'timer', 'pending'];
    const statusesBefore: Array<string | undefined> = [];
    for (const id of survivors) statusesBefore.push(await statusOf(engine, id));
    expect(statusesBefore[0]).toBe('running');
    expect(statusesBefore[3]).toBe('pending');
    expect(statusesBefore.some((status) => status === 'completed' || status === undefined)).toBe(
      false,
    );

    // Manual mode arms no sweep of its own; only `runMaintenance()` runs one.
    expect(engine.getRetentionOverview().nextSweepAt).toBeNull();
    clock.now = START + 100 * HOUR;
    await engine.runMaintenance();

    expect(await engine.get('finished')).toBeNull();
    const statusesAfter: Array<string | undefined> = [];
    for (const id of survivors) statusesAfter.push(await statusOf(engine, id));
    expect(statusesAfter).toEqual(statusesBefore);

    release.resolve('done');
    expect(await runningHandle.result()).toBe('done');
  });

  it('applies a workflow-level retention in place of the engine default', async () => {
    const storage = openStorage();
    const clock = { now: START };
    const engine = track(
      new Engine({
        storage,
        getNow: () => clock.now,
        backgroundTasks: 'manual',
        retention: { completed: '1h' },
      }),
    );
    engine.register(workflow({ name: 'engine-default' }).execute(finishWith('done')));
    engine.register(
      workflow({ name: 'long-lived', retention: { completed: '10h' } }).execute(finishWith('done')),
    );
    const shortHandle = await engine.start('engine-default', null, { id: 'short' });
    const longHandle = await engine.start('long-lived', null, { id: 'long' });
    await Promise.all([shortHandle.result(), longHandle.result()]);

    clock.now = START + 2 * HOUR;
    await engine.runMaintenance();
    expect(await engine.get('short')).toBeNull();
    expect(await engine.get('long')).not.toBeNull();

    clock.now = START + 11 * HOUR;
    await engine.runMaintenance();
    expect(await engine.get('long')).toBeNull();
  });

  it('keeps exactly the configured checkpoint history once a missed prune converges', async () => {
    const limit = 2;
    const step = activity({ name: 'step', execute: async (value: number) => value });
    const definition = workflow({ name: 'stepper' })
      .activities({ step })
      .execute(async function* (ctx) {
        yield* ctx.run(step, 1);
        yield* ctx.run(step, 2);
        yield* ctx.run(step, 3);
        yield* ctx.waitForSignal('go');
        yield* ctx.run(step, 4);
        yield* ctx.run(step, 5);
        return 'done';
      });
    const historyOf = async (storage: BunSQLiteStorage): Promise<string[]> => {
      const keys: string[] = [];
      for await (const key of storageKeys(storage, `${KEYS.checkpoint('run')}:`)) keys.push(key);
      return keys;
    };

    // A limit far above the step count never prunes: every step before the park is left behind,
    // as if each prune after its commit had been missed.
    const firstStorage = openStorage();
    const unpruned = new Engine({
      storage: firstStorage,
      backgroundTasks: 'manual',
      checkpointHistory: 100,
    });
    unpruned.register(definition);
    await unpruned.start('stepper', null, { id: 'run' });
    await waitUntil(
      async () => {
        const history = await historyOf(firstStorage);
        return history.length >= 3;
      },
      { message: 'three checkpoints before the run parks' },
    );
    const leftBehind = await historyOf(firstStorage);
    expect(leftBehind.length).toBeGreaterThan(limit);
    unpruned[Symbol.dispose]();
    firstStorage[Symbol.dispose]();
    disposables.length = 0;

    const storage = openStorage();
    const engine = track(
      new Engine({ storage, backgroundTasks: 'manual', checkpointHistory: limit }),
    );
    engine.register(definition);
    const [handle] = await engine.recoverAll();
    await engine.signal('run', 'go', null);
    expect(await handle!.result()).toBe('done');

    expect(await historyOf(storage)).toHaveLength(limit);
  });
});
