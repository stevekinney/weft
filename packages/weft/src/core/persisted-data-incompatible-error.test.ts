import { describe, expect, it } from 'bun:test';

import { MemoryStorage } from '../embedded/storage/src/index.ts';
import { rejectionOf } from '../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { assertCompatiblePersistedDataVersion } from './engine/persisted-data-version.ts';
import {
  CURRENT_PERSISTED_DATA_SCHEMA_VERSION,
  PERSISTED_DATA_SCHEMA_VERSION_KEY,
  PersistedDataIncompatibleError,
} from './persisted-data-incompatible-error.ts';

async function messageForStamp(stamp: number): Promise<string> {
  const storage = new MemoryStorage();
  await storage.put(PERSISTED_DATA_SCHEMA_VERSION_KEY, new TextEncoder().encode(String(stamp)));
  try {
    await assertCompatiblePersistedDataVersion(storage);
  } catch (error) {
    if (error instanceof PersistedDataIncompatibleError) return error.message;
    throw error;
  }
  throw new Error(`A store stamped v${stamp} was accepted`);
}

describe('PersistedDataIncompatibleError direction', () => {
  it('says a store stamped with a newer schema was written by a newer Weft', async () => {
    const found = CURRENT_PERSISTED_DATA_SCHEMA_VERSION + 1;
    const message = await messageForStamp(found);

    expect(message).toContain('newer Weft version');
    expect(message).not.toContain('older');
    expect(message).toContain(`v${found}`);
    expect(message).toContain(`v${CURRENT_PERSISTED_DATA_SCHEMA_VERSION}`);
  });

  it('says a store stamped with an older schema was written by an older Weft', async () => {
    const message = await messageForStamp(CURRENT_PERSISTED_DATA_SCHEMA_VERSION - 1);

    expect(message).toContain('older Weft version');
    expect(message).not.toContain('newer');
  });

  it('leaves a refused store exactly as it found it', async () => {
    const storage = new MemoryStorage();
    const stamp = new TextEncoder().encode(String(CURRENT_PERSISTED_DATA_SCHEMA_VERSION + 1));
    await storage.put(PERSISTED_DATA_SCHEMA_VERSION_KEY, stamp);
    await storage.put('wf:run', new Uint8Array([1, 2, 3]));
    const snapshot = async (): Promise<string> => {
      const entries: string[] = [];
      for await (const [key, value] of storage.scan('')) entries.push(`${key}=${value.join()}`);
      return entries.join('|');
    };
    const before = await snapshot();

    expect(await rejectionOf(assertCompatiblePersistedDataVersion(storage))).toBeInstanceOf(
      PersistedDataIncompatibleError,
    );

    expect(await snapshot()).toBe(before);
  });

  it('says a store with no stamp is pre-versioned', () => {
    const error = new PersistedDataIncompatibleError(null, CURRENT_PERSISTED_DATA_SCHEMA_VERSION);

    expect(error.message).toContain('pre-versioned');
  });
});
