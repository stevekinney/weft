/**
 * COR-3024: `retryFailed` reactivates a failed run under the same id, execution token and
 * generation, so nothing the failed attempt's teardown compares can tell the two attempts apart.
 * Each row holds one write of that teardown, retries the run while it is held, and releases it:
 * the retried attempt must be untouched.
 */
import { describe, expect, it } from 'bun:test';

import { MemoryStorage, type BatchOperation } from '../../../embedded/storage/src/index.ts';
import { rejectionOf } from '../../../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { quietFor, waitUntil } from '../../../../test-support/embedded/testing/src/wait-until.ts';
import { KEYS } from '../../../storage/keys.ts';
import { Engine, ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING } from '../../engine.ts';
import { workflow, type EngineOptions, type WorkflowContext } from '../../types.ts';
import { CheckpointCommitFailedError } from '../checkpoint-commit-failed-error.ts';
import { WorkflowHandle } from '../handles.ts';
import { getInternals } from '../internals.ts';
import {
  createRefusingStorage,
  putsCheckpoint,
  putsKey,
  type RefusingStorage,
} from '../storage-write-refusal.test-support.ts';
import { ATTEMPTS, NO_WAIT, readState, statusOf } from '../storage-write-retry.test-support.ts';

const ID = 'raced';
const DEADLINE_INDEX = `timer-idx:deadline:${ID}`;

type Matches = (operations: readonly BatchOperation[]) => boolean;

function deletesUnder(prefix: string): Matches {
  return (operations) =>
    operations.some((operation) => operation.type === 'delete' && operation.key.startsWith(prefix));
}

/** One write of the failed attempt's teardown, and what the run needs for the engine to make it. */
type Gap = {
  readonly gap: string;
  readonly matches: Matches;
  readonly concurrency?: boolean;
  readonly deadline?: boolean;
  readonly ownership?: EngineOptions['ownership'];
  readonly seed?: (refusing: RefusingStorage) => Promise<void>;
};

/** The failure write itself needs no row: it holds the state write lock a reactivation takes. */
const GAPS: readonly Gap[] = [
  {
    gap: 'the concurrency slot release',
    matches: putsKey(KEYS.workflowConcurrency('retried', 'retried')),
    concurrency: true,
  },
  { gap: 'the attribute record removal', matches: deletesUnder(KEYS.attribute(ID)) },
  { gap: 'the deadline timer cancel', matches: deletesUnder(DEADLINE_INDEX), deadline: true },
  { gap: 'the retained attribute write', matches: putsKey(KEYS.attribute(ID)) },
  {
    gap: 'the claim release',
    matches: deletesUnder(KEYS.workflowOwnerHolder(ID)),
    ownership: 'workflow-lease',
  },
  {
    gap: 'the review sweep',
    matches: deletesUnder(`review:${ID}:`),
    seed: (refusing) => refusing.base.put(`review:${ID}:seeded`, new Uint8Array()),
  },
  { gap: 'the scratch sweep', matches: deletesUnder(KEYS.workflowHeaders(ID)) },
];

/** A `result()` asked for now, by an engine of any registry. */
function resultNow(engine: object): Promise<unknown> {
  const result = new WorkflowHandle(ID, getInternals(engine).engine).result();
  void result.catch(() => {});
  return result;
}

describe('a retry while a write of the failed attempt teardown is held', () => {
  it.each(GAPS)('leaves the retried run alone: $gap', async (row) => {
    const activities: string[] = [];
    const definition = workflow({
      name: 'retried',
      ...(row.concurrency === true ? { concurrency: { max: 1, key: () => 'retried' } } : {}),
    }).execute(async function* (ctx: WorkflowContext) {
      const first = yield* ctx.run(() => {
        activities.push('before');
        return 'a';
      });
      const refresh = yield* ctx.race([ctx.waitForSignal<string>('refresh'), ctx.sleep(60_000)]);
      const second = yield* ctx.run(() => {
        activities.push('after');
        return 'b';
      });
      return [first, refresh ?? 'timeout', second].join(':');
    });
    const refusing = createRefusingStorage(new MemoryStorage());
    await using engine = await Engine.create({
      storage: refusing.storage,
      workflows: { retried: definition },
      recover: false,
      ...(row.ownership === undefined ? {} : { ownership: row.ownership }),
    });
    getInternals(engine).storageWriteRetryDelaysForTesting = NO_WAIT;
    const handle = await engine.start(definition.name, null, {
      id: ID,
      ...(row.deadline === true ? { executionTimeout: '10m' } : {}),
    });
    const original = handle.result();
    void original.catch(() => {});
    await engine[ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING](ID);
    const { workflowExecutionToken: token } = await readState(refusing, ID);
    await row.seed?.(refusing);

    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const hold = async (): Promise<void> => {
      held.resolve();
      await release.promise;
    };
    refusing.arm();
    refusing.refuse({ matches: putsCheckpoint(ID), times: ATTEMPTS });
    refusing.refuse({ matches: row.matches, mode: 'pass', times: 1, before: hold });
    const signalled = engine.signal(ID, 'refresh', 'one');
    await held.promise;
    expect(await statusOf(refusing, ID)).toBe('failed');

    const retry = engine.retryFailed(ID);
    // Asked as soon as the retry answers, which is while the write is still held if the retry did
    // not wait for the teardown.
    const fresh = retry.then(() => resultNow(engine));
    void fresh.catch(() => {});
    await quietFor(50);
    release.resolve();

    expect(await retry).toEqual({ workflowId: ID, status: 'retried' });
    await signalled;
    if (row.deadline === true) expect(await refusing.base.get(DEADLINE_INDEX)).not.toBeNull();
    await engine.signal(ID, 'refresh', 'two');
    await waitUntil(async () => (await statusOf(refusing, ID)) === 'completed', {
      message: 'the retried run to complete',
    });

    expect(await fresh).toBe('a:two:b');
    expect(await rejectionOf(original)).toBeInstanceOf(CheckpointCommitFailedError);
    const state = await readState(refusing, ID);
    expect([state.id, state.workflowExecutionToken]).toEqual([ID, token]);
    expect(activities).toEqual(['before', 'after']);
    expect(getInternals(engine).signalWaiters.size).toBe(0);
  });

  it('leaves the retried run of a body that threw alone', async () => {
    let broken = true;
    const definition = workflow({ name: 'threw' }).execute(async function* (ctx: WorkflowContext) {
      const first = yield* ctx.run(() => 'a');
      if (broken) throw new Error('body');
      return first;
    });
    const refusing = createRefusingStorage(new MemoryStorage());
    await using engine = await Engine.create({
      storage: refusing.storage,
      workflows: { threw: definition },
      recover: false,
    });
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    refusing.arm();
    refusing.refuse({
      matches: deletesUnder(KEYS.attribute(ID)),
      mode: 'pass',
      times: 1,
      before: async () => {
        held.resolve();
        await release.promise;
      },
    });
    const handle = await engine.start(definition.name, null, { id: ID });
    const original = handle.result();
    void original.catch(() => {});
    await held.promise;
    broken = false;

    const retry = engine.retryFailed(ID);
    const fresh = retry.then(() => resultNow(engine));
    void fresh.catch(() => {});
    await quietFor(50);
    release.resolve();

    expect(await retry).toEqual({ workflowId: ID, status: 'retried' });
    await waitUntil(async () => (await statusOf(refusing, ID)) === 'completed', {
      message: 'the retried run to complete',
    });
    // No activity count: a body that threw replays the activity it had not yet checkpointed.
    expect(await fresh).toBe('a');
    expect(await rejectionOf(original)).toHaveProperty('message', 'body');
  });
});
