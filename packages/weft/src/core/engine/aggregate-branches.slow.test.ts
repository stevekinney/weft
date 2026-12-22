import { MemoryStorage } from '../../embedded/storage/src/index.ts';
import { rejectionOf } from '../../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { describe, expect, it } from 'bun:test';
import { encode } from '../codec.ts';
import { Engine } from '../engine.ts';
import type { WorkflowState } from '../types.ts';
import { aggregate } from './aggregate.ts';
import { getInternals } from './internals.ts';
import { MAX_LIST_SCAN_ROWS, WorkflowListScanCapExceededError } from './workflow-indexes.ts';

function completedState(workflowId: string, overrides: Partial<WorkflowState> = {}): WorkflowState {
  const now = Date.now();
  return {
    id: workflowId,
    type: 'attribute-grouped',
    status: 'completed',
    input: null,
    versionTuple: { workflowVersion: 'test' },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('aggregate scan caps', () => {
  it('rejects a full scan larger than the scan cap', async () => {
    const stateBytes = encode(completedState('cap-full'));
    class OversizedScanStorage extends MemoryStorage {
      override async *scan(prefix: string): AsyncIterableIterator<[string, Uint8Array]> {
        if (prefix !== 'wf:') return;
        for (let index = 0; index <= MAX_LIST_SCAN_ROWS; index += 1) {
          yield [`wf:cap-${String(index)}`, stateBytes];
        }
      }
    }
    await using engine = new Engine({ storage: new OversizedScanStorage() });

    const error = await rejectionOf(
      aggregate(getInternals(engine), undefined, { groupBy: 'status' }),
    );

    expect(error).toBeInstanceOf(WorkflowListScanCapExceededError);
  });
});
