import { describe, expect, it } from 'bun:test';

import { MemoryStorage } from '../../embedded/storage/src/index.ts';
import { decode } from '../codec.ts';
import type { TimerEntry } from '../types.ts';
import { armBranchSleepTimer, settleBranchSleepTimerRemovals } from './branch-sleep-timers.ts';
import { Engine } from './index.ts';
import { getInternals } from './internals.ts';

const FIRE_AT = 1_700_003_600_000;

/** A race's sleep branch, with the workflow-independent id a coordinator stamps on it. */
const raceSleep = {
  type: 'sleep',
  operationId: 'race:0:1',
  duration: 3_600_000,
  scheduledFireAt: FIRE_AT,
} as const;

async function storedTimer(storage: MemoryStorage, id: string): Promise<TimerEntry | undefined> {
  const deadlineKey = await storage.get(`timer-idx:${id}`);
  if (deadlineKey === null) return undefined;
  const entry = await storage.get(decode(deadlineKey) as string);
  return entry === null ? undefined : (decode(entry) as TimerEntry);
}

describe('a branch sleep timer', () => {
  it('belongs to its own workflow when two runs reach the same race step at the same deadline', async () => {
    using storage = new MemoryStorage();
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    const internals = getInternals(engine);
    const first = armBranchSleepTimer(internals, 'first', raceSleep, () => {});
    const second = armBranchSleepTimer(internals, 'second', raceSleep, () => {});
    await Promise.all([first.written, second.written]);

    expect(await storedTimer(storage, 'sleep:first:race:0:1')).toMatchObject({
      workflowId: 'first',
    });
    expect(await storedTimer(storage, 'sleep:second:race:0:1')).toMatchObject({
      workflowId: 'second',
    });

    first.release(false);
    await settleBranchSleepTimerRemovals(internals, 'first');
    expect(await storedTimer(storage, 'sleep:first:race:0:1')).toBeUndefined();
    expect(await storedTimer(storage, 'sleep:second:race:0:1')).toMatchObject({
      workflowId: 'second',
    });
    second.release(true);
  });

  it('is not removed for a run that settles after a same-id replacement rewrote it', async () => {
    using storage = new MemoryStorage();
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    const internals = getInternals(engine);
    const settledRun = armBranchSleepTimer(internals, 'reused', raceSleep, () => {});
    await settledRun.written;

    // A `start-new` replacement reaches the same race step and writes the same timer id, at the
    // same deadline, under its own token.
    const replacement: TimerEntry = {
      id: 'sleep:reused:race:0:1',
      workflowId: 'reused',
      fireAt: FIRE_AT,
      kind: 'sleep',
      workflowExecutionToken: 'replacement',
    };
    await internals.scheduler.schedule(replacement);

    settledRun.release(false);
    await settleBranchSleepTimerRemovals(internals, 'reused');
    expect(await storedTimer(storage, replacement.id)).toEqual(replacement);
  });
});
