/**
 * `bootstrapWorkflowLeaseOwnership` (ADR 0002): the standalone unit that runs
 * Gate 1 + Gate 2 for `ownership: 'workflow-lease'` and, only once they pass,
 * constructs the claim registry, its renewal task, and a metrics recorder fed
 * by the renewal task's `onPassComplete` seam. `Engine`-level ordering (before
 * `recoverAll`, before the scheduler starts, on both construction paths) is
 * pinned separately in `workflow-lease-ownership.test.ts`.
 */
import { describe, expect, it, mock } from 'bun:test';

import {
  MemoryStorage,
  type Storage,
  type StorageCapabilities,
} from '../../embedded/storage/src/index.ts';
import { throwingRejectionOf } from '../../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { KEYS } from '../../storage/keys.ts';
import { encode } from '../codec.ts';
import { workflowSource } from '../source/index.ts';
import { workflow, type WorkflowState } from '../types.ts';
import { canResolveRevisionLocally } from './dynamic-source-execution.ts';
import { Engine } from './index.ts';
import { getInternals } from './internals.ts';
import { OwnershipModeMismatchError } from './lease-errors.ts';
import type { OwnerSideSignalPollTarget } from './owner-side-signal-poll.ts';
import {
  bootstrapWorkflowLeaseOwnership,
  buildOwnerSideSignalPollTarget,
  createWorkflowClaimReclaimTarget,
  createWorkflowClaimRenewalTarget,
  type OwnerSideSignalPollSources,
  WORKFLOW_CLAIM_TAKEOVER_MAX_ATTEMPTS,
} from './ownership-bootstrap.ts';
import {
  encodeEpoch,
  encodeOwnershipModeMarker,
  encodeWorkflowClaimHolder,
} from './workflow-claim-codec.ts';
import { WorkflowClaimMetricsCollector } from './workflow-claim-metrics.ts';
import type { WorkflowClaimRenewResult } from './workflow-claim-registry.ts';
import { WorkflowClaimRegistry } from './workflow-claim-registry.ts';
import { createWorkflowClaimTestStorage } from './workflow-claim.test-support.ts';

const TTL_MS = 30_000;
const RENEW_MS = 5_000;

function createWorkflowState(
  workflowId: string,
  overrides: Partial<WorkflowState> = {},
): WorkflowState {
  return {
    createdAt: 1_000,
    id: workflowId,
    input: null,
    startedAt: 1_000,
    status: 'running',
    type: 'workflow',
    updatedAt: 1_000,
    versionTuple: { workflowVersion: '1' },
    ...overrides,
  };
}

async function putWorkflowState(
  storage: Storage,
  workflowId: string,
  overrides: Partial<WorkflowState> = {},
): Promise<void> {
  await storage.put(KEYS.workflow(workflowId), encode(createWorkflowState(workflowId, overrides)));
}

function makeClock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let value = start;
  return {
    now: () => value,
    advance: (ms: number) => {
      value += ms;
    },
  };
}

/** A `WorkflowClaimRegistry` whose `renew()` always resolves to a canned result. */
class CannedRenewRegistry extends WorkflowClaimRegistry {
  readonly #canned: WorkflowClaimRenewResult;

  constructor(canned: WorkflowClaimRenewResult) {
    super({
      storage: new MemoryStorage(),
      engineId: 'engine-a',
      getNow: () => 0,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    this.#canned = canned;
  }

  override async renew(): Promise<WorkflowClaimRenewResult> {
    return this.#canned;
  }
}

describe('createWorkflowClaimRenewalTarget', () => {
  it('resolves on a "renewed" result', async () => {
    const registry = new CannedRenewRegistry({ status: 'renewed', workflowId: 'wf-1' });
    const target = createWorkflowClaimRenewalTarget(registry);

    expect(await target.renewWorkflowClaim('wf-1')).toBeUndefined();
  });

  it('resolves (does not reject) on a "not-held" result — the benign release race', async () => {
    const registry = new CannedRenewRegistry({ status: 'not-held', workflowId: 'wf-1' });
    const target = createWorkflowClaimRenewalTarget(registry);

    expect(await target.renewWorkflowClaim('wf-1')).toBeUndefined();
  });

  it('rejects on a "lost" result', async () => {
    const registry = new CannedRenewRegistry({ status: 'lost', workflowId: 'wf-1' });
    const target = createWorkflowClaimRenewalTarget(registry);

    expect(await throwingRejectionOf(target.renewWorkflowClaim('wf-1'))).toThrow(
      /lost its ownership claim/,
    );
  });

  it('delegates listHeldWorkflowIds to the registry', async () => {
    const registry = new WorkflowClaimRegistry({
      storage: new MemoryStorage(),
      engineId: 'engine-a',
      getNow: () => 0,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    await registry.acquire('wf-1');
    const target = createWorkflowClaimRenewalTarget(registry);

    expect(target.listHeldWorkflowIds()).toEqual(['wf-1']);
  });
});

describe('bootstrapWorkflowLeaseOwnership', () => {
  it('constructs a registry, renewal task, and metrics recorder after the gates pass', async () => {
    using storage = new MemoryStorage();
    const clock = makeClock();

    const result = await bootstrapWorkflowLeaseOwnership({
      storage,
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });

    expect(result.registry).toBeInstanceOf(WorkflowClaimRegistry);
    expect(result.metrics.snapshot()).toEqual({
      attempts: {
        acquired: 0,
        takeover: 0,
        lost_race: 0,
        deposed: 0,
        backoff_skipped: 0,
      },
      activeClaims: 0,
      renewalFailures: 0,
    });

    const marker = await storage.get(KEYS.ownershipModeMarker());
    expect(marker).not.toBeNull();
  });

  it('threads a provided signalPollTarget straight into the renewal task', async () => {
    using storage = new MemoryStorage();
    const clock = makeClock();
    const signalPollTarget: OwnerSideSignalPollTarget = {
      listParkedSignalWaits: () => [],
      hasBufferedSignal: async () => false,
      wakeWorkflow: async () => {},
    };

    const result = await bootstrapWorkflowLeaseOwnership({
      storage,
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
      signalPollTarget,
    });
    const pass = await result.renewalTask.runOnce();

    expect(pass.signalPoll).toEqual({
      status: 'completed',
      result: {
        startedAt: expect.any(Number),
        finishedAt: expect.any(Number),
        outcomes: [],
        wokenCount: 0,
      },
    });
  });

  it('propagates a Gate 1 failure (no conditionalBatch) and constructs nothing', async () => {
    const base = new MemoryStorage();
    const noCasStorage: Storage = {
      capabilities: (): StorageCapabilities => ({
        ...base.capabilities(),
        conditionalBatch: false,
      }),
      get: (key) => base.get(key),
      put: (key, value) => base.put(key, value),
      delete: (key) => base.delete(key),
      scan: (prefix, options) => base.scan(prefix, options),
      batch: (operations) => base.batch(operations),
      [Symbol.dispose]: () => base[Symbol.dispose](),
    };

    expect(
      await throwingRejectionOf(
        bootstrapWorkflowLeaseOwnership({
          storage: noCasStorage,
          getNow: () => 0,
          claimTtlMs: TTL_MS,
          claimRenewIntervalMs: RENEW_MS,
        }),
      ),
    ).toThrow(/conditionalBatch/);

    // No marker was stamped — Gate 1 fails before Gate 2 ever touches storage.
    expect(await base.get(KEYS.ownershipModeMarker())).toBeNull();
  });

  it('propagates a Gate 2 mismatch and constructs nothing', async () => {
    using storage = new MemoryStorage();
    await storage.put(
      KEYS.ownershipModeMarker(),
      encodeOwnershipModeMarker({ mode: 'lease', establishedAt: 5 }),
    );

    expect(
      await throwingRejectionOf(
        bootstrapWorkflowLeaseOwnership({
          storage,
          getNow: () => 0,
          claimTtlMs: TTL_MS,
          claimRenewIntervalMs: RENEW_MS,
        }),
      ),
    ).toThrow(OwnershipModeMismatchError);
  });

  it('bridges a "lost" renewal outcome and the registry active-claim count into the metrics recorder', async () => {
    using storage = new MemoryStorage();
    const clock = makeClock();

    const engineA = await bootstrapWorkflowLeaseOwnership({
      storage,
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    await engineA.registry.acquire('wf-1');
    await engineA.registry.acquire('wf-2');
    expect(engineA.metrics.snapshot().activeClaims).toBe(0); // no pass has run yet

    // Simulate engine A stalling past the grace window while a second engine
    // takes over wf-1 — the same cross-registry race
    // `workflow-claim-registry.test.ts` uses for its own takeover coverage.
    clock.advance(TTL_MS * 10);
    const engineB = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-b',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const takeover = await engineB.takeover('wf-1');
    expect(takeover.status).toBe('acquired');

    const pass = await engineA.renewalTask.runOnce();

    expect(pass.outcomes).toEqual(
      expect.arrayContaining([
        { workflowId: 'wf-1', status: 'failed', error: expect.any(Error) },
        { workflowId: 'wf-2', status: 'renewed' },
      ]),
    );
    const snapshot = engineA.metrics.snapshot();
    expect(snapshot.renewalFailures).toBe(1);
    // Engine A's own bookkeeping drops wf-1 once its renewal is confirmed
    // lost, so only wf-2 remains in its held-id count.
    expect(snapshot.activeClaims).toBe(1);
  });
});

async function putHolder(storage: Storage, workflowId: string, engineId: string): Promise<void> {
  await storage.put(
    KEYS.workflowOwnerHolder(workflowId),
    encodeWorkflowClaimHolder({ engineId, epoch: 1, expiresAt: 1_000, claimedAt: 500 }),
  );
  await storage.put(KEYS.workflowOwnerEpoch(workflowId), encodeEpoch(1));
}

describe('createWorkflowClaimReclaimTarget · ownerless running workflows', () => {
  it('records lost_race when a competitor claims an ownerless workflow mid-acquire', async () => {
    const base = new MemoryStorage();
    await putWorkflowState(base, 'wf-ownerless');
    const gated = createWorkflowClaimTestStorage(base);
    const metrics = new WorkflowClaimMetricsCollector();
    const registry = new WorkflowClaimRegistry({
      storage: gated.storage,
      engineId: 'engine-a',
      getNow: () => 0,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const competitor = new WorkflowClaimRegistry({
      storage: base,
      engineId: 'engine-b',
      getNow: () => 0,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });

    // The workflow is running with no holder at all, so takeover reports
    // 'no-claim' and this engine falls through to a plain acquire. A competitor
    // claims it in the window before that acquire commits, so the CAS loses.
    // That is contention, not a storage fault, and must be counted as such.
    gated.queueBeforeCommit(async () => {
      await competitor.acquire('wf-ownerless');
    });

    const reclaimTarget = createWorkflowClaimReclaimTarget(registry, gated.storage, metrics);
    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-ownerless');

    expect(metrics.snapshot().attempts.lost_race).toBeGreaterThan(0);
    expect(registry.currentEpoch('wf-ownerless')).toBeNull();
    // The competitor now holds a live claim, so the retry sees it as unexpired.
    expect(result).toEqual({ status: 'not-eligible' });
  });

  it('records acquired when it claims an ownerless running workflow', async () => {
    const storage = new MemoryStorage();
    await putWorkflowState(storage, 'wf-free');
    const metrics = new WorkflowClaimMetricsCollector();
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: () => 0,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const driven: string[] = [];
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      metrics,
      async (workflowId: string) => {
        driven.push(workflowId);
      },
    );

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-free');

    expect(result).toEqual({ status: 'reclaimed' });
    expect(metrics.snapshot().attempts.acquired).toBe(1);
    expect(driven).toEqual(['wf-free']);
  });

  it('treats an undecodable workflow record as not-running rather than throwing', async () => {
    const storage = new MemoryStorage();
    // Corrupt bytes where a workflow state should be: the status read must fail
    // closed to "not running" so a garbage record never gets handed a claim.
    await storage.put(KEYS.workflow('wf-corrupt'), new Uint8Array([0xff, 0xfe, 0x00]));
    const metrics = new WorkflowClaimMetricsCollector();
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: () => 0,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const reclaimTarget = createWorkflowClaimReclaimTarget(registry, storage, metrics);

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-corrupt');

    expect(result).toEqual({ status: 'not-eligible' });
    expect(registry.currentEpoch('wf-corrupt')).toBeNull();
  });
});

describe('createWorkflowClaimReclaimTarget', () => {
  it('excludes ids this engine already holds from the candidate list', async () => {
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-foreign', 'engine-b');
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: () => 0,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    await registry.acquire('wf-mine');
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
    );

    const candidates = await reclaimTarget.listReclaimCandidateWorkflowIds();

    expect(candidates).toEqual(['wf-foreign']);
  });

  it('maps a successful takeover to "reclaimed" without recording backoff_skipped', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-1', 'engine-b');
    await putWorkflowState(storage, 'wf-1');
    clock.advance(TTL_MS * 10); // far past any grace-adjusted expiry
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const metrics = new WorkflowClaimMetricsCollector();
    const reclaimTarget = createWorkflowClaimReclaimTarget(registry, storage, metrics);

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-1');

    expect(result).toEqual({ status: 'reclaimed' });
    expect(registry.currentEpoch('wf-1')).not.toBeNull();
    expect(metrics.snapshot().attempts.backoff_skipped).toBe(0);
  });

  it('maps a live (not-expired) holder to "not-eligible" without retrying', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await storage.put(
      KEYS.workflowOwnerHolder('wf-1'),
      encodeWorkflowClaimHolder({
        engineId: 'engine-b',
        epoch: 1,
        expiresAt: clock.now() + TTL_MS,
        claimedAt: clock.now(),
      }),
    );
    await storage.put(KEYS.workflowOwnerEpoch('wf-1'), encodeEpoch(1));
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
    );

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-1');

    expect(result).toEqual({ status: 'not-eligible' });
  });

  it('maps an absent claim to "not-eligible"', async () => {
    const storage = new MemoryStorage();
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: () => 0,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
    );

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-never-claimed');

    expect(result).toEqual({ status: 'not-eligible' });
  });

  it(`retries a lost-race CAS up to ${WORKFLOW_CLAIM_TAKEOVER_MAX_ATTEMPTS} attempts and then gives up`, async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-1', 'engine-b');
    clock.advance(TTL_MS * 10);
    const gated = createWorkflowClaimTestStorage(storage);
    for (let attempt = 0; attempt < WORKFLOW_CLAIM_TAKEOVER_MAX_ATTEMPTS; attempt += 1) {
      gated.queueForceFalse();
    }
    const registry = new WorkflowClaimRegistry({
      storage: gated.storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      gated.storage,
      new WorkflowClaimMetricsCollector(),
    );

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-1');

    expect(result).toEqual({ status: 'lost-race' });
    expect(registry.currentEpoch('wf-1')).toBeNull();
  });

  it(`succeeds on the ${WORKFLOW_CLAIM_TAKEOVER_MAX_ATTEMPTS}th attempt, proving the bound is inclusive`, async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-1', 'engine-b');
    await putWorkflowState(storage, 'wf-1');
    clock.advance(TTL_MS * 10);
    const gated = createWorkflowClaimTestStorage(storage);
    for (let attempt = 0; attempt < WORKFLOW_CLAIM_TAKEOVER_MAX_ATTEMPTS - 1; attempt += 1) {
      gated.queueForceFalse();
    }
    const registry = new WorkflowClaimRegistry({
      storage: gated.storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      gated.storage,
      new WorkflowClaimMetricsCollector(),
    );

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-1');

    expect(result).toEqual({ status: 'reclaimed' });
  });

  it('a backoff-skipped result short-circuits the retry loop and records the metric', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    const gated = createWorkflowClaimTestStorage(storage);
    const registry = new WorkflowClaimRegistry({
      storage: gated.storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    await registry.acquire('wf-1');
    gated.queueForceFalse();
    expect(await registry.renew('wf-1')).toEqual({ status: 'lost', workflowId: 'wf-1' }); // starts the cooldown
    const metrics = new WorkflowClaimMetricsCollector();
    const reclaimTarget = createWorkflowClaimReclaimTarget(registry, gated.storage, metrics);

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-1');

    expect(result).toEqual({ status: 'backoff-skipped' });
    expect(metrics.snapshot().attempts.backoff_skipped).toBe(1);
  });
});

describe('bootstrapWorkflowLeaseOwnership · reclaim scan (end-to-end)', () => {
  it('reclaims an expired stranded claim and skips a still-live one, via renewalTask.runOnce()', async () => {
    using storage = new MemoryStorage();
    const clock = makeClock();

    const crashed = await bootstrapWorkflowLeaseOwnership({
      storage,
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    await crashed.registry.acquire('wf-stranded');
    await putWorkflowState(storage, 'wf-stranded');
    // A second, still-healthy claim on the same crashed engine's storage,
    // freshly re-stamped as live right before the successor's pass runs.
    await putHolder(storage, 'wf-live', 'engine-still-healthy');

    // The crashed engine never renews again; a successor bootstraps fresh
    // against the same store and, after enough time passes, its reclaim scan
    // should take over the stranded claim while leaving the live one alone.
    clock.advance(TTL_MS * 10);
    await storage.put(
      KEYS.workflowOwnerHolder('wf-live'),
      encodeWorkflowClaimHolder({
        engineId: 'engine-still-healthy',
        epoch: 1,
        expiresAt: clock.now() + TTL_MS,
        claimedAt: clock.now(),
      }),
    );
    const successor = await bootstrapWorkflowLeaseOwnership({
      storage,
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });

    const pass = await successor.renewalTask.runOnce();

    expect(pass.reclaim).toMatchObject({
      status: 'completed',
      outcomes: expect.arrayContaining([
        { workflowId: 'wf-stranded', status: 'reclaimed' },
        { workflowId: 'wf-live', status: 'not-eligible' },
      ]),
    });
    expect(successor.registry.currentEpoch('wf-stranded')).not.toBeNull();
    expect(successor.registry.currentEpoch('wf-live')).toBeNull();
  });
});

describe('createWorkflowClaimReclaimTarget · redrive retry on a failed onReclaimed drive (WFT-79 Finding 2)', () => {
  it('keeps a failed drive pending and retries it directly (no takeover CAS) on a later attempt', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-1', 'engine-b');
    await putWorkflowState(storage, 'wf-1');
    clock.advance(TTL_MS * 10);
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    let driveCalls = 0;
    let shouldFail = true;
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
      async () => {
        driveCalls += 1;
        if (shouldFail) throw new Error('drive failed');
      },
    );

    // First pass: takeover succeeds, drive throws. The claim IS held (durable
    // ownership moved); the error is rethrown rather than swallowed.
    expect(await throwingRejectionOf(reclaimTarget.attemptWorkflowClaimTakeover('wf-1'))).toThrow(
      'drive failed',
    );
    expect(driveCalls).toBe(1);
    expect(registry.currentEpoch('wf-1')).not.toBeNull();

    // The failed drive is excluded from the ordinary holder-keyed scan (this
    // engine now holds wf-1's only holder record), but IS included via the
    // pending-redrive set — proving the bug this finding closes: without it,
    // this id would never appear as a candidate again.
    const candidates = await reclaimTarget.listReclaimCandidateWorkflowIds();
    expect(candidates).toContain('wf-1');

    // A later pass retries the drive directly — no takeover attempted (the
    // claim is already held, and the workflow is still `running`).
    shouldFail = false;
    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-1');
    expect(result).toEqual({ status: 'reclaimed' });
    expect(driveCalls).toBe(2);
    expect(registry.currentEpoch('wf-1')).not.toBeNull();

    // Now that the drive succeeded, it drops out of the pending-redrive set.
    const candidatesAfter = await reclaimTarget.listReclaimCandidateWorkflowIds();
    expect(candidatesAfter).not.toContain('wf-1');
  });

  it('releases the claim (instead of renewing it forever) when the workflow reached a terminal state while its redrive was pending', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-1', 'engine-b');
    await putWorkflowState(storage, 'wf-1');
    clock.advance(TTL_MS * 10);
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
      async () => {
        throw new Error('drive failed');
      },
    );
    expect(await throwingRejectionOf(reclaimTarget.attemptWorkflowClaimTakeover('wf-1'))).toThrow();
    expect(registry.currentEpoch('wf-1')).not.toBeNull();

    // The workflow reaches a terminal state (e.g. an external cancel landed
    // on it) while the redrive is still pending.
    await putWorkflowState(storage, 'wf-1', { status: 'completed' });

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-1');

    expect(result).toEqual({ status: 'not-eligible' });
    // The now-moot claim was released rather than renewed indefinitely.
    expect(registry.currentEpoch('wf-1')).toBeNull();
    const candidates = await reclaimTarget.listReclaimCandidateWorkflowIds();
    expect(candidates).not.toContain('wf-1');
  });

  it('falls through to the ordinary takeover path instead of forcing a redrive once this engine no longer holds the claim', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-1', 'engine-b');
    await putWorkflowState(storage, 'wf-1');
    clock.advance(TTL_MS * 10);
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
      async () => {
        throw new Error('drive failed');
      },
    );
    expect(await throwingRejectionOf(reclaimTarget.attemptWorkflowClaimTakeover('wf-1'))).toThrow();
    expect(registry.currentEpoch('wf-1')).not.toBeNull(); // marked pending-redrive

    // A third engine takes the claim over (e.g. this engine's own renewal
    // stalled and it lost the race), and this engine's registry reconciles
    // that loss the same way an ordinary failed renewal would.
    const competitor = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-c',
      getNow: () => clock.now() + TTL_MS * 10,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const competitorTakeover = await competitor.takeover('wf-1');
    expect(competitorTakeover.status).toBe('acquired');
    expect(await registry.renew('wf-1')).toEqual({ status: 'lost', workflowId: 'wf-1' });
    expect(registry.currentEpoch('wf-1')).toBeNull();

    // The next attempt falls through to the ordinary takeover path (this
    // engine no longer holds anything to redrive) rather than forcing a
    // redrive against a claim it does not have — the losing `renew()` above
    // started this engine's own anti-thrash cooldown for `wf-1`, so the
    // takeover attempt is suppressed as `backoff-skipped`. Either that or a
    // `not-expired` holder read proves the same thing: the ordinary path ran
    // instead of forcing a redrive, which would have thrown the callback's
    // error rather than resolving.
    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-1');
    expect(result).toEqual({ status: 'backoff-skipped' });
  });

  it('does not force-replay a start-new replacement now actively held under a new epoch, even though the id is still pending-redrive (WFT-79)', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-1', 'engine-b');
    await putWorkflowState(storage, 'wf-1');
    clock.advance(TTL_MS * 10);
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const driven: string[] = [];
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
      async (workflowId) => {
        driven.push(workflowId);
        throw new Error('drive failed');
      },
    );
    // First pass: takeover succeeds under epoch E1, drive throws — wf-1 is
    // now pending-redrive at E1.
    expect(await throwingRejectionOf(reclaimTarget.attemptWorkflowClaimTakeover('wf-1'))).toThrow();
    const originalEpoch = registry.currentEpoch('wf-1');
    expect(originalEpoch).not.toBeNull();
    expect(driven).toEqual(['wf-1']);

    // This SAME engine loses the claim (e.g. a renewal loss), then
    // re-acquires the SAME workflow id under a brand-new epoch E2 — modeling
    // `onTerminalConflict: 'start-new'` replacing the terminated run with a
    // new one this engine happens to pick up, now ACTIVELY EXECUTING. The
    // pending-redrive entry from E1 is still sitting there, unrelated to E2.
    await registry.release('wf-1');
    expect(registry.currentEpoch('wf-1')).toBeNull();
    const reacquireResult = await registry.acquire('wf-1');
    expect(reacquireResult.status).toBe('acquired');
    const newEpoch = registry.currentEpoch('wf-1');
    expect(newEpoch).not.toBeNull();
    expect(newEpoch).not.toBe(originalEpoch);

    // A later reclaim pass must NOT force-replay this actively-executing
    // replacement as though it were the E1 generation that failed to drive —
    // that would call `onReclaimed` a second time and duplicate whatever
    // pre-checkpoint effects the E2 generator has already produced.
    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-1');

    expect(result).toEqual({ status: 'not-eligible' });
    expect(driven).toEqual(['wf-1']); // still just the one E1 drive — never re-driven for E2
    // The stale E1 pending-redrive entry was dropped: this id no longer
    // surfaces as a redrive candidate for a generation that no longer exists.
    const candidates = await reclaimTarget.listReclaimCandidateWorkflowIds();
    expect(candidates).not.toContain('wf-1');
  });
});

describe('createWorkflowClaimReclaimTarget · ownerless-but-running acquire fallback (WFT-79 Finding 3)', () => {
  it('acquires (not takeover) a running workflow with no holder record at all, then drives it', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putWorkflowState(storage, 'wf-ownerless'); // running; no holder/epoch key exists yet.
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const driven: string[] = [];
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
      async (workflowId) => {
        driven.push(workflowId);
      },
    );

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-ownerless');

    expect(result).toEqual({ status: 'reclaimed' });
    expect(driven).toEqual(['wf-ownerless']);
    expect(registry.currentEpoch('wf-ownerless')).toBe(1);
    expect(await storage.get(KEYS.workflowOwnerHolder('wf-ownerless'))).not.toBeNull();
  });

  it('does not acquire a "no-claim" candidate that has already reached a terminal state', async () => {
    const storage = new MemoryStorage();
    await putWorkflowState(storage, 'wf-done', { status: 'completed' });
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: () => 0,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
    );

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-done');

    expect(result).toEqual({ status: 'not-eligible' });
    expect(registry.currentEpoch('wf-done')).toBeNull();
    expect(await storage.get(KEYS.workflowOwnerHolder('wf-done'))).toBeNull();
  });
});

describe('createWorkflowClaimReclaimTarget · workflow-type eligibility (WFT-79)', () => {
  it('skips a fresh takeover for a workflow type this engine has not registered', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-unregistered-type', 'engine-b');
    await putWorkflowState(storage, 'wf-unregistered-type', { type: 'other-workflow-type' });
    clock.advance(TTL_MS * 10); // far past any grace-adjusted expiry
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const driven: string[] = [];
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
      async (workflowId) => {
        driven.push(workflowId);
      },
      (workflowType) => workflowType === 'a-registered-type', // this engine never registers 'other-workflow-type'
    );

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-unregistered-type');

    expect(result).toEqual({ status: 'not-eligible' });
    expect(driven).toEqual([]);
    // Never even attempted the CAS — the holder record is untouched.
    expect(registry.currentEpoch('wf-unregistered-type')).toBeNull();
    const holderBytes = await storage.get(KEYS.workflowOwnerHolder('wf-unregistered-type'));
    expect(holderBytes).not.toBeNull();
  });

  it('proceeds with a fresh takeover for a workflow type this engine has registered', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-registered-type', 'engine-b');
    await putWorkflowState(storage, 'wf-registered-type', { type: 'a-registered-type' });
    clock.advance(TTL_MS * 10);
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const driven: string[] = [];
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
      async (workflowId) => {
        driven.push(workflowId);
      },
      (workflowType) => workflowType === 'a-registered-type',
    );

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-registered-type');

    expect(result).toEqual({ status: 'reclaimed' });
    expect(driven).toEqual(['wf-registered-type']);
    expect(registry.currentEpoch('wf-registered-type')).not.toBeNull();
  });

  it('runs the fresh-takeover eligibility check against the persisted type, absent state reading as not eligible', async () => {
    const storage = new MemoryStorage();
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: () => 0,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const isTypeRegistered = mock(() => true);
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
      undefined,
      isTypeRegistered,
    );

    // No persisted state at all for this id — the eligibility helper reads
    // absent state as "not eligible" (fail closed) without ever invoking the
    // caller's `isTypeRegistered` predicate at all, matching
    // `isWorkflowStillRunning`'s own absent-state posture.
    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-never-existed');

    expect(result).toEqual({ status: 'not-eligible' });
    expect(isTypeRegistered).not.toHaveBeenCalled();
  });

  it('treats an undecodable workflow record as not eligible rather than throwing', async () => {
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-corrupt-type-check', 'engine-b');
    await storage.put(KEYS.workflow('wf-corrupt-type-check'), new Uint8Array([0xff, 0xfe, 0x00]));
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: () => 100_000_000, // far past any grace-adjusted expiry
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const isTypeRegistered = mock(() => true);
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
      undefined,
      isTypeRegistered,
    );

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-corrupt-type-check');

    expect(result).toEqual({ status: 'not-eligible' });
    expect(registry.currentEpoch('wf-corrupt-type-check')).toBeNull();
  });
});

/**
 * `isWorkflowTypeRegistered` (ADR 0002's reclaim-eligibility gate, wired at
 * `index.ts`) closes the WFT-15/16 boundary: before WFT-19, it read only
 * `internals.workflowDefinitionsByName` — eager registrations — so an
 * engine that `registerSource()`-registered (but had not yet resolved) a
 * dynamic-source type, or had resolved a DIFFERENT revision than the one a
 * stranded run is pinned to, could never reclaim that run's claim,
 * permanently stranding it. These tests exercise the real
 * `canResolveRevisionLocally()` predicate against real `EngineInternals` (not
 * a hand-rolled mock), wired through `createWorkflowClaimReclaimTarget`'s
 * `isTypeRegistered` the same way `index.ts` wires it, proving the fix
 * end to end.
 */
describe('createWorkflowClaimReclaimTarget · source+revision-aware eligibility (WFT-19)', () => {
  function reclaimTargetFor(
    engine: Engine,
    storage: Storage,
    registry: WorkflowClaimRegistry,
    driven: string[],
  ) {
    const internals = getInternals(engine);
    return createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
      async (workflowId) => {
        driven.push(workflowId);
      },
      (workflowType, revision) => canResolveRevisionLocally(internals, workflowType, revision),
    );
  }

  it('(a) is eligible for takeover when the type is registerSource()-registered but not yet resolved (was ineligible before this fix)', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-unresolved-source', 'engine-b');
    await putWorkflowState(storage, 'wf-unresolved-source', { type: 'dyn-a', revision: 'rev-a' });
    clock.advance(TTL_MS * 10);
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const definition = workflow({ name: 'dyn-a' }).execute(async function* () {
      return 'done';
    });
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    engine.registerSource(
      workflowSource(
        { name: 'dyn-a', location: './a.ts', exportName: 'a', revision: 'rev-a' },
        async () => ({ a: definition }),
      ),
    );
    const driven: string[] = [];
    const reclaimTarget = reclaimTargetFor(engine, storage, registry, driven);

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-unresolved-source');

    expect(result).toEqual({ status: 'reclaimed' });
    expect(driven).toEqual(['wf-unresolved-source']);
  });

  it('(b) a legacy record (revision: undefined) on a type with 2+ registered candidates is NOT eligible — mirrors resolveExecutableRegistrationForRevision()\'s "legacy-ambiguous" classification', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-legacy-ambiguous', 'engine-b');
    // `revision` omitted entirely — `Partial<WorkflowState>` under
    // `exactOptionalPropertyTypes` rejects an explicit `revision: undefined`
    // for an optional (`revision?: string`) field; omitting the key is the
    // "legacy, pre-pinning record" shape.
    await putWorkflowState(storage, 'wf-legacy-ambiguous', { type: 'dyn-multi' });
    clock.advance(TTL_MS * 10);
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const definitionA = workflow({ name: 'dyn-multi', description: 'A' }).execute(
      async function* () {
        return 'A';
      },
    );
    const definitionB = workflow({ name: 'dyn-multi', description: 'B' }).execute(
      async function* () {
        return 'B';
      },
    );
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    engine.registerSource(
      workflowSource(
        { name: 'dyn-multi', location: './a.ts', exportName: 'a', revision: 'rev-a' },
        async () => ({ a: definitionA }),
      ),
    );
    engine.registerSource(
      workflowSource(
        { name: 'dyn-multi', location: './b.ts', exportName: 'b', revision: 'rev-b' },
        async () => ({ b: definitionB }),
      ),
    );
    const driven: string[] = [];
    const reclaimTarget = reclaimTargetFor(engine, storage, registry, driven);

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-legacy-ambiguous');

    expect(result).toEqual({ status: 'not-eligible' });
    expect(driven).toEqual([]);
  });

  it('(c) a record pinned to a specific revision this process has registered IS eligible', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-pinned-registered', 'engine-b');
    await putWorkflowState(storage, 'wf-pinned-registered', {
      type: 'dyn-multi',
      revision: 'rev-b',
    });
    clock.advance(TTL_MS * 10);
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const definitionA = workflow({ name: 'dyn-multi', description: 'A' }).execute(
      async function* () {
        return 'A';
      },
    );
    const definitionB = workflow({ name: 'dyn-multi', description: 'B' }).execute(
      async function* () {
        return 'B';
      },
    );
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    engine.registerSource(
      workflowSource(
        { name: 'dyn-multi', location: './a.ts', exportName: 'a', revision: 'rev-a' },
        async () => ({ a: definitionA }),
      ),
    );
    engine.registerSource(
      workflowSource(
        { name: 'dyn-multi', location: './b.ts', exportName: 'b', revision: 'rev-b' },
        async () => ({ b: definitionB }),
      ),
    );
    const driven: string[] = [];
    const reclaimTarget = reclaimTargetFor(engine, storage, registry, driven);

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-pinned-registered');

    expect(result).toEqual({ status: 'reclaimed' });
    expect(driven).toEqual(['wf-pinned-registered']);
  });

  it('(d) a record pinned to a revision this process has NOT registered is NOT eligible, including "was the sole candidate, now a different one is registered"', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-pinned-unregistered', 'engine-b');
    await putWorkflowState(storage, 'wf-pinned-unregistered', {
      type: 'dyn-moved',
      revision: 'rev-old',
    });
    clock.advance(TTL_MS * 10);
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    // Only 'rev-new' is registered on this process now — 'rev-old' (the
    // pin) was the sole candidate at some earlier point but has since been
    // replaced.
    const definitionNew = workflow({ name: 'dyn-moved', description: 'new' }).execute(
      async function* () {
        return 'new';
      },
    );
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    engine.registerSource(
      workflowSource(
        { name: 'dyn-moved', location: './new.ts', exportName: 'new', revision: 'rev-new' },
        async () => ({ new: definitionNew }),
      ),
    );
    const driven: string[] = [];
    const reclaimTarget = reclaimTargetFor(engine, storage, registry, driven);

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-pinned-unregistered');

    expect(result).toEqual({ status: 'not-eligible' });
    expect(driven).toEqual([]);
  });

  it('(e) an eager-registered type is unaffected regardless of the pinned revision', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putHolder(storage, 'wf-eager', 'engine-b');
    await putWorkflowState(storage, 'wf-eager', {
      type: 'eager-type',
      revision: 'whatever-arbitrary-pin',
    });
    clock.advance(TTL_MS * 10);
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const definition = workflow({ name: 'eager-type' }).execute(async function* () {
      return 'done';
    });
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    engine.register(definition);
    const driven: string[] = [];
    const reclaimTarget = reclaimTargetFor(engine, storage, registry, driven);

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-eager');

    expect(result).toEqual({ status: 'reclaimed' });
    expect(driven).toEqual(['wf-eager']);
  });
});

describe('createWorkflowClaimReclaimTarget · running-state/acquire TOCTOU (WFT-79)', () => {
  /**
   * Gate the storage read `WorkflowClaimRegistry.acquire`/`takeover` performs
   * first (`wf-owner-holder:<id>`), so the terminal transition can be forced
   * to commit strictly BETWEEN the pre-CAS `isWorkflowStillRunning` read and
   * the CAS itself landing — the exact window `confirmStillRunningOrReleaseFreshClaim`
   * exists to close via its OWN fresh post-acquire read.
   */
  function createHolderReadGatedStorage(
    base: MemoryStorage,
    workflowId: string,
    onGateReached: () => void,
    // Which occurrence of the `wf-owner-holder:<id>` read to gate (1-based).
    // `WorkflowClaimRegistry.takeover()` itself reads this key first, before
    // `WorkflowClaimRegistry.acquire()` ever runs — for a workflow with NO
    // holder record at all, `takeover()` returns `'no-claim'` from that FIRST
    // read alone, so gating occurrence 1 pauses inside `takeover()`, not
    // `acquire()`. Callers exercising the ownerless-acquire path's own
    // post-acquire race must gate occurrence 2 (`acquire()`'s own read)
    // instead, or the state flip becomes visible to the PRE-acquire
    // `isWorkflowStillRunning` check instead of the intended POST-acquire one.
    gateOccurrence = 1,
  ): { storage: Storage; release: () => void } {
    let releaseGate: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let occurrence = 0;
    let gated = false;
    const storage: Storage = {
      capabilities: () => base.capabilities(),
      async get(key) {
        if (key === KEYS.workflowOwnerHolder(workflowId) && !gated) {
          occurrence += 1;
          if (occurrence === gateOccurrence) {
            gated = true;
            onGateReached();
            await gate;
          }
        }
        return base.get(key);
      },
      put: (key, value) => base.put(key, value),
      delete: (key) => base.delete(key),
      scan: (prefix, options) => base.scan(prefix, options),
      batch: (operations) => base.batch(operations),
      conditionalBatch: base.conditionalBatch?.bind(base),
      [Symbol.dispose]: () => base[Symbol.dispose](),
    };
    return {
      storage,
      release: () => releaseGate?.(),
    };
  }

  it('acquireOwnerlessRunningClaim releases (and does not drive) a workflow that turned terminal during the acquire CAS', async () => {
    const clock = makeClock();
    const base = new MemoryStorage();
    await putWorkflowState(base, 'wf-race'); // running; no holder record — the ownerless-acquire path.
    let signalReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      signalReached = resolve;
    });
    const { storage: gatedStorage, release } = createHolderReadGatedStorage(
      base,
      'wf-race',
      signalReached,
      // No holder record exists at all, so `takeover()`'s own read (occurrence
      // 1) already returns 'no-claim' immediately — gate `acquire()`'s read
      // (occurrence 2) instead, so the state flip below happens strictly
      // between the pre-acquire status check and the acquire CAS landing.
      2,
    );
    const registry = new WorkflowClaimRegistry({
      storage: gatedStorage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const driven: string[] = [];
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      gatedStorage,
      new WorkflowClaimMetricsCollector(),
      async (workflowId) => {
        driven.push(workflowId);
      },
    );

    const attemptPromise = reclaimTarget.attemptWorkflowClaimTakeover('wf-race');
    await reached;

    // A terminal transition commits while the acquire CAS's own holder read
    // is gated in flight — the state read `isWorkflowStillRunning` already
    // performed before this call started acquire cannot see this.
    await putWorkflowState(base, 'wf-race', { status: 'completed' });
    release();

    const result = await attemptPromise;

    expect(result).toEqual({ status: 'not-eligible' });
    expect(driven).toEqual([]);
    // The claim landed by the CAS, then was released by the fresh post-acquire
    // check — never left held and renewed indefinitely.
    expect(registry.currentEpoch('wf-race')).toBeNull();
    expect(await base.get(KEYS.workflowOwnerHolder('wf-race'))).toBeNull();
  });

  it('handleTakeoverAcquired releases (and does not drive) a workflow whose expired holder sits beside an already-terminal state', async () => {
    const clock = makeClock();
    const base = new MemoryStorage();
    await putHolder(base, 'wf-expired', 'engine-b');
    await putWorkflowState(base, 'wf-expired');
    clock.advance(TTL_MS * 10); // far past any grace-adjusted expiry
    let signalReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      signalReached = resolve;
    });
    const { storage: gatedStorage, release } = createHolderReadGatedStorage(
      base,
      'wf-expired',
      signalReached,
    );
    const registry = new WorkflowClaimRegistry({
      storage: gatedStorage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const driven: string[] = [];
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      gatedStorage,
      new WorkflowClaimMetricsCollector(),
      async (workflowId) => {
        driven.push(workflowId);
      },
    );

    const attemptPromise = reclaimTarget.attemptWorkflowClaimTakeover('wf-expired');
    await reached;

    // The previous holder crashed after the workflow completed but before
    // this engine's reclaim scan runs — the takeover CAS only fences on the
    // holder/epoch keys, never workflow status.
    await putWorkflowState(base, 'wf-expired', { status: 'completed' });
    release();

    const result = await attemptPromise;

    expect(result).toEqual({ status: 'not-eligible' });
    expect(driven).toEqual([]);
    expect(registry.currentEpoch('wf-expired')).toBeNull();
    expect(await base.get(KEYS.workflowOwnerHolder('wf-expired'))).toBeNull();
  });

  it("handleTakeoverAcquired releases (and does not drive) a claim whose workflow was replaced (onTerminalConflict: 'start-new') by a revision this engine is not eligible for, between the pre-CAS eligibility read and the CAS landing (WFT-19 review round 4, Codex)", async () => {
    const clock = makeClock();
    const base = new MemoryStorage();
    await putHolder(base, 'wf-revision-swap', 'engine-b');
    // Pinned to 'rev-a' at the moment `isEligibleForFreshTakeover` reads it —
    // this engine is eligible for 'rev-a' only (see `isTypeRegistered` below).
    await putWorkflowState(base, 'wf-revision-swap', { type: 'dyn', revision: 'rev-a' });
    clock.advance(TTL_MS * 10); // far past any grace-adjusted expiry
    let signalReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      signalReached = resolve;
    });
    const { storage: gatedStorage, release } = createHolderReadGatedStorage(
      base,
      'wf-revision-swap',
      signalReached,
    );
    const registry = new WorkflowClaimRegistry({
      storage: gatedStorage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const driven: string[] = [];
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      gatedStorage,
      new WorkflowClaimMetricsCollector(),
      async (workflowId) => {
        driven.push(workflowId);
      },
      // Eligible for 'rev-a' only — mirrors an engine that has registered
      // (and can resolve) exactly one revision of a dynamic-source type.
      (workflowType, revision) => workflowType === 'dyn' && revision === 'rev-a',
    );

    const attemptPromise = reclaimTarget.attemptWorkflowClaimTakeover('wf-revision-swap');
    await reached;

    // An `onTerminalConflict: 'start-new'` replacement lands on the SAME
    // workflow id while the takeover CAS's own holder read is gated in
    // flight — pinned to 'rev-b', a revision this engine is NOT eligible
    // for. The pre-CAS `isEligibleForFreshTakeover` read (already performed
    // before this call started) cannot see this.
    await putWorkflowState(base, 'wf-revision-swap', { type: 'dyn', revision: 'rev-b' });
    release();

    const result = await attemptPromise;

    expect(result).toEqual({ status: 'not-eligible' });
    expect(driven).toEqual([]);
    // The claim landed by the takeover CAS, then was released by the fresh
    // post-acquire eligibility re-check — never left held and renewed
    // indefinitely against a revision this engine cannot actually run,
    // which would otherwise strand the workflow forever (a failed
    // `onReclaimed` drive is retried in place, never released).
    expect(registry.currentEpoch('wf-revision-swap')).toBeNull();
    expect(await base.get(KEYS.workflowOwnerHolder('wf-revision-swap'))).toBeNull();
  });

  it('handleTakeoverAcquired still drives when the pre-CAS-eligible revision is UNCHANGED at the post-CAS re-check (no false-positive release)', async () => {
    const clock = makeClock();
    const base = new MemoryStorage();
    await putHolder(base, 'wf-revision-stable', 'engine-b');
    await putWorkflowState(base, 'wf-revision-stable', { type: 'dyn', revision: 'rev-a' });
    clock.advance(TTL_MS * 10);
    const registry = new WorkflowClaimRegistry({
      storage: base,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const driven: string[] = [];
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      base,
      new WorkflowClaimMetricsCollector(),
      async (workflowId) => {
        driven.push(workflowId);
      },
      (workflowType, revision) => workflowType === 'dyn' && revision === 'rev-a',
    );

    const result = await reclaimTarget.attemptWorkflowClaimTakeover('wf-revision-stable');

    expect(result).toEqual({ status: 'reclaimed' });
    expect(driven).toEqual(['wf-revision-stable']);
    expect(registry.currentEpoch('wf-revision-stable')).not.toBeNull();
  });

  it('handleTakeoverAcquired releases (and does not drive) a claim whose workflow record decodes as corrupt at the post-CAS re-check', async () => {
    const clock = makeClock();
    const base = new MemoryStorage();
    await putHolder(base, 'wf-corrupt-post-cas', 'engine-b');
    await putWorkflowState(base, 'wf-corrupt-post-cas', { type: 'dyn', revision: 'rev-a' });
    clock.advance(TTL_MS * 10);
    let signalReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      signalReached = resolve;
    });
    const { storage: gatedStorage, release } = createHolderReadGatedStorage(
      base,
      'wf-corrupt-post-cas',
      signalReached,
    );
    const registry = new WorkflowClaimRegistry({
      storage: gatedStorage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const driven: string[] = [];
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      gatedStorage,
      new WorkflowClaimMetricsCollector(),
      async (workflowId) => {
        driven.push(workflowId);
      },
      (workflowType, revision) => workflowType === 'dyn' && revision === 'rev-a',
    );

    const attemptPromise = reclaimTarget.attemptWorkflowClaimTakeover('wf-corrupt-post-cas');
    await reached;

    // The workflow record is overwritten with undecodable bytes while the
    // takeover CAS's own holder read is gated in flight — mirrors the
    // pre-CAS corrupt-state fixtures elsewhere in this file
    // (`wf-corrupt`/`wf-corrupt-type-check`), but for the POST-CAS
    // `isWorkflowStillRunningAndEligible` re-check specifically: fail closed
    // (release, never drive) exactly like an absent or terminal record.
    await base.put(KEYS.workflow('wf-corrupt-post-cas'), new Uint8Array([0xff, 0xfe, 0x00]));
    release();

    const result = await attemptPromise;

    expect(result).toEqual({ status: 'not-eligible' });
    expect(driven).toEqual([]);
    expect(registry.currentEpoch('wf-corrupt-post-cas')).toBeNull();
    expect(await base.get(KEYS.workflowOwnerHolder('wf-corrupt-post-cas'))).toBeNull();
  });
});

describe('buildOwnerSideSignalPollTarget (WFT-79 Finding 1)', () => {
  function makeSources(overrides: Partial<OwnerSideSignalPollSources> = {}): {
    sources: OwnerSideSignalPollSources;
    resumed: string[];
    woken: Array<{ workflowId: string; waiterKey: string }>;
  } {
    const resumed: string[] = [];
    const woken: Array<{ workflowId: string; waiterKey: string }> = [];
    const sources: OwnerSideSignalPollSources = {
      listParkedInlineWorkflowIds: () => [],
      isParkedInlineWorkflow: () => false,
      parkedSignalName: () => undefined,
      listSignalWaiterEntries: () => [],
      hasBufferedSignal: async () => false,
      // Mirrors `confirmWakeOwnership`'s behavior when no claim registry is
      // installed (`ownership: 'none'`/`'lease'`), which is the default posture
      // these cases assume. Cases about the fence itself override it.
      confirmSignalWakeOwnership: async () => 'proceed',
      resumeParkedInlineWorkflow: async (workflowId) => {
        resumed.push(workflowId);
      },
      wakeSignalWaiter: (workflowId, waiterKey) => {
        woken.push({ workflowId, waiterKey });
      },
      ...overrides,
    };
    return { sources, resumed, woken };
  }

  it('lists checkpoint-parked wait-signal entries, skipping a parked id with no wait-signal pending', () => {
    const { sources } = makeSources({
      listParkedInlineWorkflowIds: () => ['wf-parked', 'wf-other-op'],
      parkedSignalName: (workflowId) => (workflowId === 'wf-parked' ? 'go' : undefined),
    });

    const target = buildOwnerSideSignalPollTarget(sources);

    expect(target.listParkedSignalWaits()).toEqual([{ workflowId: 'wf-parked', signalName: 'go' }]);
  });

  it('lists live signal-waiter entries, splitting the waiterKey on the exact known workflowId prefix', () => {
    const { sources } = makeSources({
      listSignalWaiterEntries: () => [['wf-race', 'wf-race:approve']],
    });

    const target = buildOwnerSideSignalPollTarget(sources);

    expect(target.listParkedSignalWaits()).toEqual([
      { workflowId: 'wf-race', signalName: 'approve' },
    ]);
  });

  it('wakeWorkflow resumes a checkpoint-parked workflow via resumeParkedInlineWorkflow', async () => {
    const { sources, resumed } = makeSources({
      isParkedInlineWorkflow: (workflowId) => workflowId === 'wf-parked',
    });
    const target = buildOwnerSideSignalPollTarget(sources);

    await target.wakeWorkflow('wf-parked');

    expect(resumed).toEqual(['wf-parked']);
  });

  it('does not resume or report a parked workflow for an unrelated signal name', async () => {
    const delivered: string[] = [];
    const { sources, resumed } = makeSources({
      isParkedInlineWorkflow: (workflowId) => workflowId === 'wf-parked',
      parkedSignalName: () => 'approve',
      dispatchSignalDelivered: (_workflowId, signalName) => delivered.push(signalName),
    });
    const target = buildOwnerSideSignalPollTarget(sources);

    await target.wakeWorkflow('wf-parked', 'reject');

    expect(resumed).toEqual([]);
    expect(delivered).toEqual([]);
  });

  it('reports one delivery only after a matching parked workflow resumes', async () => {
    const delivered: string[] = [];
    const { sources, resumed } = makeSources({
      isParkedInlineWorkflow: (workflowId) => workflowId === 'wf-parked',
      parkedSignalName: () => 'approve',
      dispatchSignalDelivered: (_workflowId, signalName) => delivered.push(signalName),
    });
    const target = buildOwnerSideSignalPollTarget(sources);

    await target.wakeWorkflow('wf-parked', 'approve');

    expect(resumed).toEqual(['wf-parked']);
    expect(delivered).toEqual(['approve']);
  });

  it('wakeWorkflow wakes only the CONFIRMED-buffered waiter among multiple race branches for the same workflow — never a sibling whose signal never arrived', async () => {
    const { sources, woken } = makeSources({
      listSignalWaiterEntries: () => [
        ['wf-race', 'wf-race:approve'],
        ['wf-race', 'wf-race:reject'],
      ],
      hasBufferedSignal: async (workflowId, signalName) =>
        workflowId === 'wf-race' && signalName === 'approve',
    });
    const target = buildOwnerSideSignalPollTarget(sources);

    await target.wakeWorkflow('wf-race');

    expect(woken).toEqual([{ workflowId: 'wf-race', waiterKey: 'wf-race:approve' }]);
  });

  it('wakeWorkflow is a no-op when nothing about the workflow is currently parked or waiting', async () => {
    const { sources, resumed, woken } = makeSources();
    const target = buildOwnerSideSignalPollTarget(sources);

    await target.wakeWorkflow('wf-unknown');

    expect(resumed).toEqual([]);
    expect(woken).toEqual([]);
  });

  it('wakeWorkflow does not release a live waiter when confirmSignalWakeOwnership discards it (WFT-79 Finding 1)', async () => {
    const { sources, woken } = makeSources({
      listSignalWaiterEntries: () => [['wf-race', 'wf-race:approve']],
      hasBufferedSignal: async () => true,
      confirmSignalWakeOwnership: async () => 'discard',
    });
    const target = buildOwnerSideSignalPollTarget(sources);

    await target.wakeWorkflow('wf-race');

    expect(woken).toEqual([]);
  });

  it('wakeWorkflow releases a confirmed-buffered live waiter when confirmSignalWakeOwnership proceeds', async () => {
    const { sources, woken } = makeSources({
      listSignalWaiterEntries: () => [['wf-race', 'wf-race:approve']],
      hasBufferedSignal: async () => true,
      confirmSignalWakeOwnership: async () => 'proceed',
    });
    const target = buildOwnerSideSignalPollTarget(sources);

    await target.wakeWorkflow('wf-race');

    expect(woken).toEqual([{ workflowId: 'wf-race', waiterKey: 'wf-race:approve' }]);
  });

  it('wakeWorkflow releases a confirmed-buffered live waiter when no claim registry is installed', async () => {
    // `confirmSignalWakeOwnership` is a REQUIRED source field: an optional
    // fence is one a call site can silently forget, which is how the owner-side
    // signal poll shipped unwired. Engines without a claim registry still pass
    // one — `confirmWakeOwnership` returns `'proceed'` there — so this pins the
    // `ownership: 'none'`/`'lease'` path as unchanged rather than unfenced.
    const { sources, woken } = makeSources({
      listSignalWaiterEntries: () => [['wf-race', 'wf-race:approve']],
      hasBufferedSignal: async () => true,
      confirmSignalWakeOwnership: async () => 'proceed',
    });
    const target = buildOwnerSideSignalPollTarget(sources);

    await target.wakeWorkflow('wf-race');

    expect(woken).toEqual([{ workflowId: 'wf-race', waiterKey: 'wf-race:approve' }]);
  });
});

describe('createWorkflowClaimReclaimTarget · candidate dedup across discovery and pending-redrive (WFT-79 Finding 4)', () => {
  it('never returns the same workflow id twice, even when it is both a discovered foreign holder and pending-redrive', async () => {
    const clock = makeClock();
    const storage = new MemoryStorage();
    await putWorkflowState(storage, 'wf-1');
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    await registry.acquire('wf-1');
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
      async () => {
        throw new Error('drive failed');
      },
    );

    // Mark wf-1 pending-redrive: this engine holds the claim, but the drive
    // callback throws.
    expect(await throwingRejectionOf(reclaimTarget.attemptWorkflowClaimTakeover('wf-1'))).toThrow();
    const candidatesWhileHeld = await reclaimTarget.listReclaimCandidateWorkflowIds();
    // Excluded from ordinary discovery (this engine's own held id), present
    // only via pending-redrive.
    expect(candidatesWhileHeld).toEqual(['wf-1']);

    // This engine now loses the claim to a competitor (e.g. a stalled
    // renewal), so wf-1 becomes independently discoverable as a foreign
    // holder too — while `pendingRedriveWorkflowIds` still (staleley)
    // contains it, since only `attemptWorkflowClaimTakeover` clears that
    // bookkeeping.
    const competitor = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-b',
      getNow: () => clock.now() + TTL_MS * 10,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const competitorTakeover = await competitor.takeover('wf-1');
    expect(competitorTakeover.status).toBe('acquired');
    expect(await registry.renew('wf-1')).toEqual({ status: 'lost', workflowId: 'wf-1' });
    expect(registry.currentEpoch('wf-1')).toBeNull();

    const candidatesAfterLoss = await reclaimTarget.listReclaimCandidateWorkflowIds();

    // Without the Set merge, 'wf-1' would appear twice here (once from
    // `listWorkflowClaimReclaimCandidates`'s foreign-holder scan, once from
    // `pendingRedriveWorkflowIds`), and the renewal task's pass would call
    // `attemptWorkflowClaimTakeover('wf-1')` twice — doubling the advertised
    // 5-attempt-per-pass bound to 10.
    expect(candidatesAfterLoss.filter((id) => id === 'wf-1')).toHaveLength(1);
  });
});

describe('createWorkflowClaimReclaimTarget · epoch-fenced release across an await (WFT-79 Finding 3)', () => {
  it('does not release a replacement run’s claim when a start-new races the pending terminal-state read', async () => {
    const clock = makeClock();
    const base = new MemoryStorage();
    await putWorkflowState(base, 'wf-1', { status: 'completed' });
    const registry = new WorkflowClaimRegistry({
      storage: base,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    await registry.acquire('wf-1');
    const originalEpoch = registry.currentEpoch('wf-1');
    expect(originalEpoch).not.toBeNull();

    const gateState: { release: (() => void) | null } = { release: null };
    let signalReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      signalReached = resolve;
    });
    const gatedStorage: Storage = {
      capabilities: () => base.capabilities(),
      async get(key) {
        const bytes = await base.get(key);
        if (key === KEYS.workflow('wf-1') && gateState.release === null) {
          const gatePromise = new Promise<void>((resolve) => {
            gateState.release = resolve;
          });
          signalReached();
          await gatePromise;
        }
        return bytes;
      },
      put: (key, value) => base.put(key, value),
      delete: (key) => base.delete(key),
      scan: (prefix, options) => base.scan(prefix, options),
      batch: (operations) => base.batch(operations),
      conditionalBatch: base.conditionalBatch?.bind(base),
      [Symbol.dispose]: () => base[Symbol.dispose](),
    };
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      gatedStorage,
      new WorkflowClaimMetricsCollector(),
      async () => {
        throw new Error('drive must never run: the workflow is terminal');
      },
    );

    const attemptPromise = reclaimTarget.attemptWorkflowClaimTakeover('wf-1');

    // Deterministically wait for the terminal-state read to be in flight and
    // paused at the gate, rather than a fixed-delay sleep.
    await reached;

    // A `start-new` replaces the terminal run on the same workflow id while
    // the read above is pending: release the old generation and mint a new
    // one.
    const releaseResult = await registry.release('wf-1');
    expect(releaseResult.status).toBe('released');
    const reacquireResult = await registry.acquire('wf-1');
    expect(reacquireResult.status).toBe('acquired');
    const replacementEpoch = registry.currentEpoch('wf-1');
    expect(replacementEpoch).not.toBe(originalEpoch);

    // Let the pending terminal-state read resolve.
    gateState.release?.();

    const result = await attemptPromise;

    expect(result).toEqual({ status: 'not-eligible' });
    // The replacement run's claim must survive: `release(workflowId)` keys
    // only on workflow id, so calling it unconditionally here would have
    // deleted the REPLACEMENT's live holder record instead of the terminal
    // generation this call actually inspected.
    expect(registry.currentEpoch('wf-1')).toBe(replacementEpoch);
    expect(await base.get(KEYS.workflowOwnerHolder('wf-1'))).not.toBeNull();
  });
});

describe('createWorkflowClaimReclaimTarget · disposal quiescence (WFT-79 Finding 2)', () => {
  it('releases a claim that lands mid-disposal instead of driving or stranding it', async () => {
    const clock = makeClock();
    const base = new MemoryStorage();
    await putWorkflowState(base, 'wf-1');
    await putHolder(base, 'wf-1', 'engine-b');
    clock.advance(TTL_MS * 10); // far past grace-adjusted expiry, so takeover is eligible
    const gated = createWorkflowClaimTestStorage(base);
    const registry = new WorkflowClaimRegistry({
      storage: gated.storage,
      engineId: 'engine-a',
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const driven: string[] = [];
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      gated.storage,
      new WorkflowClaimMetricsCollector(),
      async (workflowId) => {
        driven.push(workflowId);
      },
    );

    // Suspend the takeover CAS mid-flight.
    const gate = gated.queueGate();
    const attemptPromise = reclaimTarget.attemptWorkflowClaimTakeover('wf-1');
    await gate.reached;

    // Disposal begins while the CAS is in flight — mirrors
    // `bootstrapWorkflowLeaseOwnership`'s wrapped `renewalTask.stop()`
    // calling this synchronously before `Engine`'s disposal path releases
    // every claim via `registry.releaseAll()`.
    reclaimTarget.markDisposing();
    gate.release();

    const result = await attemptPromise;

    expect(result).toEqual({ status: 'not-eligible' });
    // `onReclaimed` must never run against a disposing host.
    expect(driven).toEqual([]);
    // The claim landed by the CAS (which had already committed by the time
    // disposal was noticed) must not be left stranded until TTL/grace expiry.
    expect(registry.currentEpoch('wf-1')).toBeNull();
    expect(await base.get(KEYS.workflowOwnerHolder('wf-1'))).toBeNull();
  });

  it('releases a claim landed via the ownerless-running acquire fallback if disposal begins mid-acquire', async () => {
    const base = new MemoryStorage();
    await putWorkflowState(base, 'wf-free'); // running; no holder record at all, so `takeover` reports 'no-claim'.
    const gated = createWorkflowClaimTestStorage(base);
    const registry = new WorkflowClaimRegistry({
      storage: gated.storage,
      engineId: 'engine-a',
      getNow: () => 0,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const driven: string[] = [];
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      gated.storage,
      new WorkflowClaimMetricsCollector(),
      async (workflowId) => {
        driven.push(workflowId);
      },
    );

    // Suspend the standalone `acquire()` CAS mid-flight (the "no-claim"
    // fallback path never calls `takeover`'s own CAS, so this is the only
    // `conditionalBatch` call this attempt makes).
    const gate = gated.queueGate();
    const attemptPromise = reclaimTarget.attemptWorkflowClaimTakeover('wf-free');
    await gate.reached;

    reclaimTarget.markDisposing();
    gate.release();

    const result = await attemptPromise;

    expect(result).toEqual({ status: 'not-eligible' });
    expect(driven).toEqual([]);
    expect(registry.currentEpoch('wf-free')).toBeNull();
    expect(await base.get(KEYS.workflowOwnerHolder('wf-free'))).toBeNull();
  });

  it('never discovers or attempts a new candidate once disposing', async () => {
    const storage = new MemoryStorage();
    await putWorkflowState(storage, 'wf-1');
    await putHolder(storage, 'wf-1', 'engine-b');
    const registry = new WorkflowClaimRegistry({
      storage,
      engineId: 'engine-a',
      getNow: () => 1_000_000_000, // far past any grace-adjusted expiry
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });
    const reclaimTarget = createWorkflowClaimReclaimTarget(
      registry,
      storage,
      new WorkflowClaimMetricsCollector(),
    );

    reclaimTarget.markDisposing();

    expect(await reclaimTarget.listReclaimCandidateWorkflowIds()).toEqual([]);
    expect(await reclaimTarget.attemptWorkflowClaimTakeover('wf-1')).toEqual({
      status: 'not-eligible',
    });
    expect(registry.currentEpoch('wf-1')).toBeNull();
  });
});

describe('bootstrapWorkflowLeaseOwnership · renewalTask.stop() quiesces the reclaim target (WFT-79 Finding 2 wiring)', () => {
  it('a pass run after stop() reclaims nothing, even for an otherwise-eligible stranded claim', async () => {
    using storage = new MemoryStorage();
    const clock = makeClock();
    await putWorkflowState(storage, 'wf-stranded');
    await putHolder(storage, 'wf-stranded', 'engine-crashed');
    clock.advance(TTL_MS * 10);

    const { renewalTask } = await bootstrapWorkflowLeaseOwnership({
      storage,
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });

    renewalTask.stop();
    const pass = await renewalTask.runOnce();

    // Disposing short-circuits candidate discovery itself, so the pass finds
    // nothing to attempt at all — the stranded claim is left exactly as it
    // was for a successor engine's own reclaim scan to pick up later.
    expect(pass.reclaim).toEqual({ status: 'completed', outcomes: [], reclaimedCount: 0 });
  });

  it('a pass run before stop() still reclaims normally (stop() has no ambient effect until called)', async () => {
    using storage = new MemoryStorage();
    const clock = makeClock();
    await putWorkflowState(storage, 'wf-stranded');
    await putHolder(storage, 'wf-stranded', 'engine-crashed');
    clock.advance(TTL_MS * 10);

    const { renewalTask } = await bootstrapWorkflowLeaseOwnership({
      storage,
      getNow: clock.now,
      claimTtlMs: TTL_MS,
      claimRenewIntervalMs: RENEW_MS,
    });

    const pass = await renewalTask.runOnce();

    expect(pass.reclaim).toMatchObject({
      status: 'completed',
      outcomes: [{ workflowId: 'wf-stranded', status: 'reclaimed' }],
    });
  });
});
