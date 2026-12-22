import { describe, expect, it } from 'bun:test';

import { MemoryStorage } from '../../embedded/storage/src/index.ts';
import {
  rejectionOf,
  throwingRejectionOf,
} from '../../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { KEYS } from '../../storage/keys.ts';
import { decode, encode } from '../codec.ts';
import type { WorkflowState } from '../types.ts';
import {
  bulkMutateWorkflowTags,
  cleanupAttributeIndex,
  mutateWorkflowTags,
} from './attributes-tags.ts';
import { decodeEpoch, encodeEpoch } from './workflow-claim-codec.ts';
import { updateWorkflowState } from './workflow-state-update.ts';

function createWorkflowState(
  workflowId: string,
  overrides: Partial<WorkflowState> = {},
): WorkflowState {
  return {
    createdAt: 1_000,
    id: workflowId,
    input: null,
    startedAt: 1_000,
    status: 'completed',
    type: 'workflow',
    updatedAt: 1_000,
    versionTuple: { workflowVersion: '1' },
    ...overrides,
  };
}

function createInternals(
  storage: MemoryStorage,
  now = 2_000,
  overrides: Record<string, unknown> = {},
) {
  return {
    deposed: false,
    leaseManager: null,
    workflowClaimRegistry: null,
    options: {
      getNow: () => now,
      ownershipMode: 'none',
    },
    registrations: new Map(),
    storage,
    workflowStateWriteChains: new Map(),
    scheduleStateOperationChains: new Map(),
    ...overrides,
  } as never;
}

async function readWorkflowState(
  storage: MemoryStorage,
  workflowId: string,
): Promise<WorkflowState | null> {
  const bytes = await storage.get(KEYS.workflow(workflowId));
  return bytes === null ? null : (decode(bytes) as WorkflowState);
}

describe('attribute and tag helpers', () => {
  it('reports a refused update when its captured workflow disappears during commit', async () => {
    const storage = new MemoryStorage();
    const workflowId = 'state-update-disappears';
    await storage.put(
      KEYS.workflow(workflowId),
      encode(createWorkflowState(workflowId, { status: 'running' })),
    );
    const originalConditionalBatch = storage.conditionalBatch.bind(storage);
    const originalGet = storage.get.bind(storage);
    let failedCommit = false;
    let workflowReads = 0;
    storage.conditionalBatch = async (...arguments_) => {
      if (!failedCommit) {
        failedCommit = true;
        throw new Error('simulated conditional race');
      }
      return originalConditionalBatch(...arguments_);
    };
    storage.get = async (key) => {
      if (key === KEYS.workflow(workflowId) && workflowReads++ > 0) return null;
      return originalGet(key);
    };

    const result = await updateWorkflowState(
      createInternals(storage),
      workflowId,
      { status: 'cancelled' },
      'external-terminal',
      { allowedStatuses: ['running'] },
    );

    expect(result).toMatchObject({ kind: 'refused', reason: 'replaced' });
  });

  it('refuses a terminal update when the expected run has no execution token', async () => {
    const storage = new MemoryStorage();
    const workflowId = 'state-update-missing-token';
    await storage.put(
      KEYS.workflow(workflowId),
      encode(
        createWorkflowState(workflowId, {
          status: 'running',
          workflowExecutionToken: 'replacement-token',
        }),
      ),
    );

    const result = await updateWorkflowState(
      createInternals(storage),
      workflowId,
      { status: 'cancelled' },
      'external-terminal',
      { allowedStatuses: ['running'], expectedWorkflowExecutionToken: null },
    );

    expect(result).toMatchObject({ kind: 'refused', reason: 'replaced' });
    expect(await readWorkflowState(storage, workflowId)).toMatchObject({
      status: 'running',
      workflowExecutionToken: 'replacement-token',
    });
  });

  it('loads persisted attributes when cleaning indexes without an explicit attribute map', async () => {
    const storage = new MemoryStorage();
    const internals = createInternals(storage);
    const workflowId = 'cleanup-attributes';
    const attributes = { customerId: 'cust-1', 'weft:status': 'completed' };

    await storage.put(KEYS.attribute(workflowId), encode(attributes));

    await cleanupAttributeIndex(internals, workflowId);
    expect(await storage.get(KEYS.attribute(workflowId))).toBeNull();

    expect(await cleanupAttributeIndex(internals, 'missing-attributes')).toBeUndefined();
  });

  it('returns false when tag mutation receives no runtime tags and removes the final tag on delete', async () => {
    const storage = new MemoryStorage();
    const workflowId = 'mutate-tags';
    await storage.put(
      KEYS.workflow(workflowId),
      encode(createWorkflowState(workflowId, { tags: ['solo'] })),
    );

    const internals = createInternals(storage);

    expect(await mutateWorkflowTags(internals, workflowId, undefined as never, 'add')).toBe(false);
    expect(await mutateWorkflowTags(internals, workflowId, ['solo'], 'remove')).toBe(true);

    const updatedState = await readWorkflowState(storage, workflowId);
    expect(updatedState?.tags).toBeUndefined();
  });

  it('honors status-filter offsets and zero limits when bulk-mutating workflow tags', async () => {
    const storage = new MemoryStorage();
    const internals = createInternals(storage);

    for (const workflowId of ['bulk-tag-a', 'bulk-tag-b', 'bulk-tag-c']) {
      await storage.put(KEYS.workflow(workflowId), encode(createWorkflowState(workflowId)));
    }

    expect(
      await bulkMutateWorkflowTags(internals, { status: 'completed', limit: 0 }, ['bulk'], 'add'),
    ).toEqual({ modified: 0 });

    expect(
      await bulkMutateWorkflowTags(
        internals,
        { status: 'completed', offset: 1, limit: 1 },
        ['bulk'],
        'add',
      ),
    ).toEqual({ modified: 1 });

    const bulkTagAState = await readWorkflowState(storage, 'bulk-tag-a');
    const bulkTagBState = await readWorkflowState(storage, 'bulk-tag-b');
    const bulkTagCState = await readWorkflowState(storage, 'bulk-tag-c');
    expect(bulkTagAState?.tags).toBeUndefined();
    expect(bulkTagBState?.tags).toEqual(['bulk']);
    expect(bulkTagCState?.tags).toBeUndefined();
  });

  it('stops snapshotting after the requested limit and rethrows non-not-found mutation failures', async () => {
    const storage = new MemoryStorage();
    const internals = createInternals(storage);

    for (const workflowId of ['bulk-limit-a', 'bulk-limit-b', 'bulk-limit-c']) {
      await storage.put(KEYS.workflow(workflowId), encode(createWorkflowState(workflowId)));
    }

    expect(
      await bulkMutateWorkflowTags(internals, { status: 'completed', limit: 1 }, ['bulk'], 'add'),
    ).toEqual({ modified: 1 });
    const bulkLimitAState = await readWorkflowState(storage, 'bulk-limit-a');
    const bulkLimitBState = await readWorkflowState(storage, 'bulk-limit-b');
    expect(bulkLimitAState?.tags).toEqual(['bulk']);
    expect(bulkLimitBState?.tags).toBeUndefined();

    const explodingStorage = new MemoryStorage();
    const explodingInternals = createInternals(explodingStorage);
    await explodingStorage.put(
      KEYS.workflow('bulk-explode'),
      encode(createWorkflowState('bulk-explode')),
    );
    explodingStorage.get = async () => {
      throw new Error('unexpected read failure');
    };

    expect(
      await throwingRejectionOf(
        bulkMutateWorkflowTags(explodingInternals, { status: 'completed' }, ['bulk'], 'add', [
          'bulk-explode',
        ]),
      ),
    ).toThrow('unexpected read failure');
  });

  it('routes "category" to the matching ADR 0002 commit shape: "external-terminal" rotates wf-owner-epoch under workflow-lease, "self" fences on this engine\'s own (absent) claim and fails closed', async () => {
    const storage = new MemoryStorage();
    const workflowId = 'update-workflow-state-category';
    await storage.put(KEYS.workflow(workflowId), encode(createWorkflowState(workflowId)));

    // No `workflowClaimRegistry` installed — mirrors today's un-wired state.
    // An EXTERNAL terminal transition never consults it, so it succeeds and
    // rotates the epoch; a SELF transition fences on this engine's own claim
    // and — holding none — fails closed immediately.
    const internals = createInternals(storage, 2_000, {
      options: { getNow: () => 2_000, ownershipMode: 'workflow-lease' },
      workflowClaimRegistry: null,
      pendingAtomicWorkflowCommitSideEffects: new Map(),
    });

    expect(
      await updateWorkflowState(
        internals,
        workflowId,
        { status: 'cancelled' },
        'external-terminal',
      ),
    ).not.toBeNull();
    expect(decodeEpoch((await storage.get(KEYS.workflowOwnerEpoch(workflowId)))!)).toBe(1);

    await storage.put(
      KEYS.workflow(workflowId),
      encode(createWorkflowState(workflowId, { status: 'running' })),
    );
    expect(
      await rejectionOf(updateWorkflowState(internals, workflowId, { status: 'failed' }, 'self')),
    ).toMatchObject({ code: 'EngineDeposedError' });
  });

  it('mutateWorkflowTags never rotates wf-owner-epoch — non-terminal external mutations do not end the run (ADR 0002)', async () => {
    const storage = new MemoryStorage();
    const workflowId = 'mutate-tags-no-rotation';
    await storage.put(
      KEYS.workflow(workflowId),
      encode(createWorkflowState(workflowId, { tags: ['solo'] })),
    );
    const seededEpochBytes = encodeEpoch(7);
    await storage.put(KEYS.workflowOwnerEpoch(workflowId), seededEpochBytes);

    const internals = createInternals(storage, 2_000, {
      options: { getNow: () => 2_000, ownershipMode: 'workflow-lease' },
    });

    expect(await mutateWorkflowTags(internals, workflowId, ['solo'], 'remove')).toBe(true);

    expect(await storage.get(KEYS.workflowOwnerEpoch(workflowId))).toEqual(seededEpochBytes);
  });
});
