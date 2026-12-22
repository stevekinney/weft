import { describe, expect, it } from 'bun:test';

import { MemoryStorage, storageKeys } from '../../embedded/storage/src/index.ts';
import { KEYS } from '../../storage/keys.ts';
import { pruneCheckpointHistory } from './checkpoint-history-prune.ts';
import type { EngineInternals } from './internals.ts';

function createInternals(storage: MemoryStorage, checkpointHistory: number): EngineInternals {
  return { options: { checkpointHistory }, storage } as unknown as EngineInternals;
}

async function seedHistory(
  storage: MemoryStorage,
  workflowId: string,
  steps: readonly number[],
): Promise<void> {
  await storage.put(KEYS.checkpoint(workflowId), new Uint8Array([0]));
  for (const step of steps) {
    await storage.put(KEYS.checkpointHistory(workflowId, step), new Uint8Array([step]));
  }
}

async function historyKeys(storage: MemoryStorage, workflowId: string): Promise<string[]> {
  const keys: string[] = [];
  for await (const key of storageKeys(storage, `${KEYS.checkpoint(workflowId)}:`)) keys.push(key);
  return keys;
}

describe('pruneCheckpointHistory', () => {
  it('deletes the newest overflow entry and every older one a missed prune left behind', async () => {
    const storage = new MemoryStorage();
    await seedHistory(storage, 'run', [1, 2, 3, 4, 5]);

    await pruneCheckpointHistory(createInternals(storage, 2), 'run', 5);

    expect(await historyKeys(storage, 'run')).toEqual([
      KEYS.checkpointHistory('run', 4),
      KEYS.checkpointHistory('run', 5),
    ]);
  });

  it('keeps the live checkpoint and the history of other runs', async () => {
    const storage = new MemoryStorage();
    await seedHistory(storage, 'run', [1, 2, 3]);
    await seedHistory(storage, 'run-other', [1, 2, 3]);

    await pruneCheckpointHistory(createInternals(storage, 1), 'run', 3);

    expect(await storage.get(KEYS.checkpoint('run'))).not.toBeNull();
    expect(await historyKeys(storage, 'run-other')).toHaveLength(3);
    expect(await historyKeys(storage, 'run')).toEqual([KEYS.checkpointHistory('run', 3)]);
  });

  it('deletes nothing while the history is within its limit or retention is off', async () => {
    const storage = new MemoryStorage();
    await seedHistory(storage, 'run', [1, 2]);

    await pruneCheckpointHistory(createInternals(storage, 2), 'run', 2);
    await pruneCheckpointHistory(createInternals(storage, 0), 'run', 2);

    expect(await historyKeys(storage, 'run')).toHaveLength(2);
  });
});
