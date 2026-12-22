/**
 * #470 Step 2: epoch fencing of durable writes. When `ownership: 'lease'` is
 * configured, every engine-generator-owned per-workflow durable write is
 * conditioned on the held lease epoch, so a deposed instance (whose lease was
 * stolen during a GC pause or partition) loses its write instead of corrupting
 * the successor's state. These tests prove the HALT — not merely that one CAS
 * returned false, but that a deposed engine sets its `deposed` flag, warns the
 * operator, tears itself down, and rejects every subsequent fenced write — and
 * that `ownership: 'none'` is a byte-for-byte no-op (plain batch, no epoch
 * condition).
 *
 * BunSQLiteStorage(':memory:') is used because its conditionalBatch is
 * transactionally atomic — MemoryStorage's in-process Map serializes operations
 * and cannot model a deposed write losing a real CAS race.
 *
 * Worker execution mode shares the exact same fence: both `persistInlineCheckpoint`
 * and `persistWorkerCheckpoint` commit through the single `commitCheckpoint` →
 * `commitFencedEngineWrite` path, and the deposition halt (`deposed` flag +
 * deferred teardown) is strategy-agnostic — it reacts to the storage CAS result,
 * not to how the turn was driven. These tests drive the inline path (cheaper,
 * deterministic without spawning a worker pool); a dedicated worker-spawn
 * deposition test would re-exercise the identical shared commit code, so it is not
 * duplicated here.
 */
import { describe, expect, it, spyOn } from 'bun:test';

import type {
  BatchOperation,
  ConditionalBatchCondition,
  Storage,
} from '../../embedded/storage/src/index.ts';
import { BunSQLiteStorage } from '../../embedded/storage-bun-sqlite/src/index.ts';
import { waitForCondition } from '../../../test-support/embedded/testing/src/fake-timers.ts';
import {
  rejectionOf,
  throwingRejectionOf,
} from '../../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { KEYS } from '../../storage/keys.ts';
import { workflow, type WorkflowContext } from '../types.ts';
import {
  commitFencedEngineWrite,
  commitFencedEngineWriteAllowingPreconditionFailure,
} from './fenced-write.ts';
import { ENGINE_LEASE_LOST_WARNING_NAME, Engine, EngineLeaseNotHeldError } from './index.ts';
import { getInternals } from './internals.ts';
import {
  WORKFLOW_CLAIM_LOST_WARNING_NAME,
  WORKFLOW_WAKE_DISCARDED_WARNING_NAME,
  WeftWorkflowClaimLostWarning,
  WeftWorkflowWakeDiscardedWarning,
  emitWorkflowClaimLostWarning,
  emitWorkflowWakeDiscardedWarning,
} from './lease-deposition.ts';

const waiterWorkflow = workflow({ name: 'deposition-waiter' }).execute(async function* (
  ctx: WorkflowContext,
) {
  yield* ctx.waitForSignal('continue');
  return 'resumed';
});

const sleeperWorkflow = workflow({ name: 'deposition-sleeper' }).execute(async function* (
  ctx: WorkflowContext,
) {
  // Parks on a durable `wf-deadline:` timer — the kind whose resume callback
  // swallows the fenced-checkpoint throw at the turn boundary, so the scheduler
  // reaches the fired-timer cleanup delete even under deposition (#563).
  yield* ctx.sleep('1h');
  return 'slept';
});

async function readEpoch(storage: Storage): Promise<number | null> {
  const raw = await storage.get(KEYS.leaseEpoch());
  if (raw === null) return null;
  return Number(new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(0, false));
}

async function readHolderId(storage: Storage): Promise<string | undefined> {
  const raw = await storage.get(KEYS.leaseHolder());
  if (raw === null) return undefined;
  const holder: { holderId?: string } = JSON.parse(new TextDecoder().decode(raw));
  return holder.holderId;
}

/**
 * Overwrite the lease keys to simulate a successor stealing the lease and bumping
 * the epoch — the deposition trigger a real GC-paused predecessor would face.
 */
async function stealLease(storage: Storage, newEpoch: number, holderId: string): Promise<void> {
  const epochBytes = new Uint8Array(8);
  new DataView(epochBytes.buffer).setBigUint64(0, BigInt(newEpoch), false);
  const holderBytes = new TextEncoder().encode(
    JSON.stringify({ holderId, expiresAt: 1e15, epoch: newEpoch }),
  );
  await storage.batch([
    { type: 'put', key: KEYS.leaseEpoch(), value: epochBytes },
    { type: 'put', key: KEYS.leaseHolder(), value: holderBytes },
  ]);
}

describe('#470 Step 2: epoch fencing of durable writes', () => {
  it('halts the engine when a fenced checkpoint commit loses its CAS to a newer epoch', async () => {
    const base = new BunSQLiteStorage(':memory:');
    // Probe conditionalBatch so we can PROVE the deposition came from the
    // epoch-fenced write path (a conditionalBatch carrying the lease:epoch
    // condition that returned false), not from the renewal heartbeat tripping
    // onLeaseLost. A failed epoch-conditioned CAS after the signal is the signal.
    let epochFencedCasFailedAfterSignal = false;
    let signalled = false;
    const storage: Storage = {
      capabilities: () => base.capabilities(),
      get: (key) => base.get(key),
      put: (key, value) => base.put(key, value),
      delete: (key) => base.delete(key),
      scan: (prefix, options) => base.scan(prefix, options),
      batch: (operations) => base.batch(operations),
      conditionalBatch: async (conditions, operations) => {
        const committed = await base.conditionalBatch(conditions, operations);
        if (!committed && signalled && conditions.some((c) => c.key === KEYS.leaseEpoch())) {
          epochFencedCasFailedAfterSignal = true;
        }
        return committed;
      },
      [Symbol.dispose]: () => base[Symbol.dispose](),
    };

    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
      ownership: 'lease',
      // A long renewal interval so the heartbeat CANNOT detect deposition before
      // the signal-driven checkpoint commit does — isolating the WRITE-FENCE path.
      leaseTtl: '10m',
      leaseRenewInterval: '5m',
    });

    const warnings: string[] = [];
    const listener = (warning: Error): void => {
      warnings.push(warning.name);
    };
    process.on('warning', listener);

    try {
      // First commit happens at epoch 1 (held): the workflow parks on the signal.
      const handle = await engine.start('deposition-waiter', null, { id: 'deposed-run' });
      await waitForCondition(
        async () => (await base.get(KEYS.checkpoint('deposed-run'))) !== null,
        { label: 'first checkpoint at epoch 1' },
      );
      expect(getInternals(engine).deposed).toBe(false);

      // A successor steals the lease (epoch 1 -> 2) while this engine believes it
      // still holds. Signal delivery is not yet fenced (Step 2 wires only the
      // checkpoint commit here), so the signal lands and drives the resume — whose
      // checkpoint commit is the first fenced write to hit the stale epoch.
      await stealLease(storage, 2, 'successor');
      signalled = true;
      await handle.signal('continue');

      // The deposition handler sets the flag synchronously on CAS failure and
      // schedules a deferred teardown. Wait for the flag (the resume commit must
      // run first), then for the engine to actually tear down.
      await waitForCondition(async () => getInternals(engine).deposed, {
        label: 'engine marked deposed',
      });
      await waitForCondition(async () => getInternals(engine).disposed, {
        label: 'deposed engine torn down',
      });
    } finally {
      process.off('warning', listener);
    }

    // Deposition came from the epoch-fenced WRITE path, not the heartbeat: an
    // epoch-conditioned conditionalBatch failed after the signal drove the commit.
    expect(epochFencedCasFailedAfterSignal).toBe(true);
    // The operator-facing warning fired (the swallowed throw surfaces nothing else).
    expect(warnings).toContain(ENGINE_LEASE_LOST_WARNING_NAME);

    // The successor's lease is intact — the deposed engine's release() CAS-failed
    // (correctly a no-op) and never clobbered the new owner.
    expect(await readEpoch(base)).toBe(2);
    expect(await readHolderId(base)).toBe('successor');

    base[Symbol.dispose]();
  });

  it('rejects every subsequent fenced write once deposed (the halt is sticky)', async () => {
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
      ownership: 'lease',
    });
    const internals = getInternals(engine);

    // Mark deposed directly (the same state the commit-path detection reaches),
    // then prove the helper short-circuits at its top — a write that STARTS after
    // deposition never touches storage.
    internals.deposed = true;

    let batched = false;
    const probe: Storage = {
      capabilities: () => storage.capabilities(),
      get: (key) => storage.get(key),
      put: (key, value) => storage.put(key, value),
      delete: (key) => storage.delete(key),
      scan: (prefix, options) => storage.scan(prefix, options),
      batch: (operations: BatchOperation[]) => {
        batched = true;
        return storage.batch(operations);
      },
      conditionalBatch: (conditions: ConditionalBatchCondition[], operations: BatchOperation[]) => {
        batched = true;
        return storage.conditionalBatch(conditions, operations);
      },
      [Symbol.dispose]: () => storage[Symbol.dispose](),
    };
    internals.storage = probe;

    expect(
      await throwingRejectionOf(
        commitFencedEngineWrite(
          internals,
          null,
          [{ type: 'put', key: 'k', value: new Uint8Array([1]) }],
          [],
          () => new Error('unused'),
        ),
      ),
    ).toThrow(/deposed/i);
    expect(batched).toBe(false);

    internals.storage = storage;
    await engine[Symbol.asyncDispose]();
    storage[Symbol.dispose]?.();
  });

  it('treats a same-epoch CAS failure as an ordinary lost race, not a deposition', async () => {
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
      ownership: 'lease',
    });
    const internals = getInternals(engine);

    // A conditionalBatch that fails its BASE condition while the epoch still matches
    // (no successor): the disambiguation re-read sees the held epoch unchanged, so
    // the failure is the caller's lost-race error — existing retry semantics — and
    // the engine is NOT deposed.
    const lostRace = new Error('lost the checkpoint race');
    expect(
      await rejectionOf(
        commitFencedEngineWrite(
          internals,
          null,
          [{ type: 'put', key: KEYS.checkpoint('x'), value: new Uint8Array([1]) }],
          // Require-absent on a key we pre-populate, forcing a base-condition failure
          // with the epoch condition still satisfied.
          [{ key: KEYS.leaseHolder(), expectedValue: null }],
          () => lostRace,
        ),
      ),
    ).toBe(lostRace);
    expect(internals.deposed).toBe(false);

    await engine[Symbol.asyncDispose]();
    storage[Symbol.dispose]?.();
  });

  it('is a byte-for-byte no-op under ownership: none (plain batch, no epoch condition)', async () => {
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
    });
    const internals = getInternals(engine);

    let plainBatchOps: BatchOperation[] | null = null;
    let conditionalUsed = false;
    const probe: Storage = {
      capabilities: () => storage.capabilities(),
      get: (key) => storage.get(key),
      put: (key, value) => storage.put(key, value),
      delete: (key) => storage.delete(key),
      scan: (prefix, options) => storage.scan(prefix, options),
      batch: (operations: BatchOperation[]) => {
        plainBatchOps = operations;
        return storage.batch(operations);
      },
      conditionalBatch: (conditions: ConditionalBatchCondition[], operations: BatchOperation[]) => {
        conditionalUsed = true;
        return storage.conditionalBatch(conditions, operations);
      },
      [Symbol.dispose]: () => storage[Symbol.dispose](),
    };
    internals.storage = probe;

    const ops: BatchOperation[] = [{ type: 'put', key: 'k', value: new Uint8Array([7]) }];
    // No base conditions + ownership: 'none' => plain batch with EXACTLY the ops
    // passed (no epoch condition appended, no conditionalBatch path taken).
    await commitFencedEngineWrite(internals, null, ops, [], () => new Error('unused'));

    expect(conditionalUsed).toBe(false);
    // Identity check via boolean to avoid the `toBe(null)` overload narrowing the
    // closure-assigned variable: the helper passed EXACTLY the caller's ops array.
    expect(plainBatchOps === ops).toBe(true);
    expect(await storage.get('k')).toEqual(new Uint8Array([7]));

    internals.storage = storage;
    await engine[Symbol.asyncDispose]();
    storage[Symbol.dispose]?.();
  });

  it('still honors base conditions under ownership: none (conditionalBatch, no epoch condition)', async () => {
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
    });
    const internals = getInternals(engine);

    let seenConditions: ConditionalBatchCondition[] | null = null;
    const probe: Storage = {
      capabilities: () => storage.capabilities(),
      get: (key) => storage.get(key),
      put: (key, value) => storage.put(key, value),
      delete: (key) => storage.delete(key),
      scan: (prefix, options) => storage.scan(prefix, options),
      batch: (operations: BatchOperation[]) => storage.batch(operations),
      conditionalBatch: (conditions: ConditionalBatchCondition[], operations: BatchOperation[]) => {
        seenConditions = conditions;
        return storage.conditionalBatch(conditions, operations);
      },
      [Symbol.dispose]: () => storage[Symbol.dispose](),
    };
    internals.storage = probe;

    const baseConditions: ConditionalBatchCondition[] = [{ key: 'guard', expectedValue: null }];
    await commitFencedEngineWrite(
      internals,
      null,
      [{ type: 'put', key: 'guarded', value: new Uint8Array([1]) }],
      baseConditions,
      () => new Error('unused'),
    );

    // The exact base conditions were used, with NO lease-epoch condition appended.
    expect(seenConditions === baseConditions).toBe(true);
    expect(seenConditions!.some((c) => c.key === KEYS.leaseEpoch())).toBe(false);

    internals.storage = storage;
    await engine[Symbol.asyncDispose]();
    storage[Symbol.dispose]?.();
  });

  it('rejects start() in lease mode before the lease is held, then allows it after recoverAll()', async () => {
    // The reachable null-epoch path: `new Engine({ ownership: 'lease' })` does not
    // acquire in the constructor (it cannot await), so a start() before recoverAll()
    // would durably write fresh state without single-writer ownership. The guard on
    // the awaited entry rejects it loudly — a surfacing reject, not the swallowed
    // fenced-write throw — telling the operator to recover first.
    const storage = new BunSQLiteStorage(':memory:');
    const engine = new Engine({ storage, ownership: 'lease' });
    engine.register(waiterWorkflow);

    expect(
      await rejectionOf(engine.start('deposition-waiter', null, { id: 'too-early' })),
    ).toBeInstanceOf(EngineLeaseNotHeldError);
    // startOrSignal shares the precondition.
    expect(
      await rejectionOf(
        engine.startOrSignal(
          'deposition-waiter',
          null,
          { name: 'continue' },
          { id: 'too-early-2' },
        ),
      ),
    ).toBeInstanceOf(EngineLeaseNotHeldError);

    // After recoverAll() acquires the lease, the same start succeeds.
    await engine.recoverAll();
    const handle = await engine.start('deposition-waiter', null, { id: 'after-recover' });
    expect(handle.id).toBe('after-recover');

    await engine[Symbol.asyncDispose]();
    storage[Symbol.dispose]?.();
  });

  it('rejects fork() and resume() in lease mode before the lease is held', async () => {
    // Cursor Bugbot catch: fork/resume are engine-owned work and must reject with
    // EngineLeaseNotHeldError before the lease is held — not be misreported as a
    // deposition by the fenced commit's resolveFenceEpochOrHalt.
    const storage = new BunSQLiteStorage(':memory:');
    const engine = new Engine({ storage, ownership: 'lease' });
    engine.register(waiterWorkflow);

    expect(await rejectionOf(engine.fork('nonexistent-src'))).toBeInstanceOf(
      EngineLeaseNotHeldError,
    );
    expect(await rejectionOf(engine.resume('nonexistent-id'))).toBeInstanceOf(
      EngineLeaseNotHeldError,
    );
    // The misuse must NOT have flipped the engine into the deposed/halting state.
    expect(getInternals(engine).deposed).toBe(false);

    await engine[Symbol.asyncDispose]();
    storage[Symbol.dispose]?.();
  });

  it('rejects every schedule mutator before the lease is held without writing or deposing', async () => {
    const mutators: ReadonlyArray<{
      name: string;
      run: (engine: Engine) => Promise<unknown>;
    }> = [
      {
        name: 'schedule',
        run: (engine) =>
          engine.schedule('deposition-waiter', null, '0 * * * *', { id: 'too-early' }),
      },
      { name: 'pauseSchedule', run: (engine) => engine.pauseSchedule('too-early') },
      { name: 'resumeSchedule', run: (engine) => engine.resumeSchedule('too-early') },
      { name: 'cancelSchedule', run: (engine) => engine.cancelSchedule('too-early') },
      {
        name: 'updateSchedule',
        run: (engine) => engine.updateSchedule('too-early', '30 * * * *'),
      },
    ];

    for (const mutator of mutators) {
      const base = new BunSQLiteStorage(':memory:');
      const durableWrites: string[] = [];
      const storage: Storage = {
        capabilities: () => base.capabilities(),
        get: (key) => base.get(key),
        put: (key, value) => {
          durableWrites.push(`put:${key}`);
          return base.put(key, value);
        },
        delete: (key) => {
          durableWrites.push(`delete:${key}`);
          return base.delete(key);
        },
        scan: (prefix, options) => base.scan(prefix, options),
        batch: (operations) => {
          durableWrites.push(
            ...operations.map((operation) => `${operation.type}:${operation.key}`),
          );
          return base.batch(operations);
        },
        conditionalBatch: (conditions, operations) => {
          durableWrites.push(
            ...operations.map((operation) => `${operation.type}:${operation.key}`),
          );
          return base.conditionalBatch(conditions, operations);
        },
        [Symbol.dispose]: () => base[Symbol.dispose](),
      };
      const engine = new Engine({ storage, ownership: 'lease' });
      engine.register(waiterWorkflow);
      const internals = getInternals(engine);
      const leaseManagerBefore = internals.leaseManager;
      const tearDownAfterDepositionBefore = internals.tearDownAfterDeposition;

      expect(await rejectionOf(mutator.run(engine)), mutator.name).toBeInstanceOf(
        EngineLeaseNotHeldError,
      );
      expect(durableWrites, mutator.name).toEqual([]);
      expect(internals.deposed, mutator.name).toBe(false);
      expect(internals.disposed, mutator.name).toBe(false);
      expect(internals.leaseManager, mutator.name).toBe(leaseManagerBefore);
      expect(internals.tearDownAfterDeposition, mutator.name).toBe(tearDownAfterDepositionBefore);

      await engine[Symbol.asyncDispose]();
      base[Symbol.dispose]?.();
    }
  });

  it('keeps schedule mutators available with a held lease and with ownership disabled', async () => {
    for (const ownership of ['lease', 'none'] as const) {
      const storage = new BunSQLiteStorage(':memory:');
      const engine = new Engine({ storage, ownership });
      engine.register(waiterWorkflow);
      if (ownership === 'lease') await engine.recoverAll();
      const scheduleId = `${ownership}-schedule`;

      await engine.schedule('deposition-waiter', null, '0 * * * *', { id: scheduleId });
      await engine.pauseSchedule(scheduleId);
      await engine.resumeSchedule(scheduleId);
      await engine.updateSchedule(scheduleId, '30 * * * *');
      await engine.cancelSchedule(scheduleId);

      expect(await engine.getSchedule(scheduleId)).toEqual(
        expect.objectContaining({ status: 'cancelled', cronExpression: '30 * * * *' }),
      );
      expect(getInternals(engine).deposed).toBe(false);

      await engine[Symbol.asyncDispose]();
      storage[Symbol.dispose]?.();
    }
  });

  it('rejects start() on a deposed engine (no longer a valid writer)', async () => {
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
      ownership: 'lease',
    });
    // Simulate the deposed state the commit-path detection reaches.
    getInternals(engine).deposed = true;

    expect(
      await rejectionOf(engine.start('deposition-waiter', null, { id: 'on-deposed' })),
    ).toBeInstanceOf(EngineLeaseNotHeldError);

    getInternals(engine).deposed = false;
    await engine[Symbol.asyncDispose]();
    storage[Symbol.dispose]?.();
  });

  it('fails closed (no unfenced write) when a lease-mode commit has no held epoch', async () => {
    // Layer-2 backstop for the helper contract: if a durable write is ever attempted
    // in lease mode without a held epoch (an invariant the start guard + boot gates
    // make unreachable), the helper must throw rather than downgrade to an
    // unconditioned batch a deposed instance could exploit.
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
      ownership: 'lease',
    });
    const internals = getInternals(engine);

    let touchedStorage = false;
    const probe: Storage = {
      capabilities: () => storage.capabilities(),
      get: (key) => storage.get(key),
      put: (key, value) => storage.put(key, value),
      delete: (key) => storage.delete(key),
      scan: (prefix, options) => storage.scan(prefix, options),
      batch: (operations: BatchOperation[]) => {
        touchedStorage = true;
        return storage.batch(operations);
      },
      conditionalBatch: (conditions: ConditionalBatchCondition[], operations: BatchOperation[]) => {
        touchedStorage = true;
        return storage.conditionalBatch(conditions, operations);
      },
      [Symbol.dispose]: () => storage[Symbol.dispose](),
    };
    internals.storage = probe;
    // Detach the lease manager so currentEpochBytes() is unavailable while ownership
    // is still 'lease' — the invariant-violation state.
    const realManager = internals.leaseManager;
    internals.leaseManager = null;

    expect(
      await throwingRejectionOf(
        commitFencedEngineWrite(
          internals,
          null,
          [{ type: 'put', key: 'k', value: new Uint8Array([1]) }],
          [],
          () => new Error('unused'),
        ),
      ),
    ).toThrow(/deposed/i);
    expect(touchedStorage).toBe(false);

    internals.leaseManager = realManager;
    internals.storage = storage;
    await engine[Symbol.asyncDispose]();
    storage[Symbol.dispose]?.();
  });

  it('fails closed (treats as deposed) when the disambiguation re-read of lease:epoch throws', async () => {
    // The liveness fail-closed branch: a fenced CAS returns false, and the
    // re-read of lease:epoch that would classify deposed-vs-lost-race itself
    // throws (a storage blip). Halting is safer than spinning while another
    // instance may own the store — the epoch CAS already blocked the write.
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
      ownership: 'lease',
    });
    const internals = getInternals(engine);

    // A storage whose conditionalBatch always fails the CAS and whose subsequent
    // get(lease:epoch) throws, forcing the disambiguation into the catch branch.
    let failedCas = false;
    const probe: Storage = {
      capabilities: () => storage.capabilities(),
      get: (key) => {
        if (failedCas && key === KEYS.leaseEpoch()) {
          throw new Error('storage unavailable during disambiguation');
        }
        return storage.get(key);
      },
      put: (key, value) => storage.put(key, value),
      delete: (key) => storage.delete(key),
      scan: (prefix, options) => storage.scan(prefix, options),
      batch: (operations: BatchOperation[]) => storage.batch(operations),
      conditionalBatch: (
        _conditions: ConditionalBatchCondition[],
        _operations: BatchOperation[],
      ) => {
        failedCas = true;
        return Promise.resolve(false);
      },
      [Symbol.dispose]: () => storage[Symbol.dispose](),
    };
    internals.storage = probe;

    expect(
      await throwingRejectionOf(
        commitFencedEngineWrite(
          internals,
          null,
          [{ type: 'put', key: 'k', value: new Uint8Array([1]) }],
          [],
          () => new Error('should not surface — re-read threw, so we halt as deposed'),
        ),
      ),
    ).toThrow(/deposed/i);
    expect(internals.deposed).toBe(true);

    internals.storage = storage;
    await waitForCondition(async () => getInternals(engine).disposed, {
      label: 'deposed engine torn down (re-read-threw path)',
    });
    storage[Symbol.dispose]?.();
  });

  it('precondition-failure variant: returns false on base-condition conflict, halts on deposition', async () => {
    // The idempotent-start fence path: a base-precondition failure with the epoch
    // still held is a legitimate "run already exists" outcome (return false); but a
    // failure caused by a stale epoch (a successor took over) must be a hard halt,
    // never a silent "already exists".
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
      ownership: 'lease',
    });
    const internals = getInternals(engine);

    // (1) Base-condition conflict while the epoch is intact → false, NOT deposed.
    await storage.put('exists', new Uint8Array([1]));
    const conflicted = await commitFencedEngineWriteAllowingPreconditionFailure(
      internals,
      null,
      [{ type: 'put', key: 'k', value: new Uint8Array([2]) }],
      [{ key: 'exists', expectedValue: null }], // require-absent on a present key → fail
    );
    expect(conflicted).toBe(false);
    expect(internals.deposed).toBe(false);

    // (2) A successor steals the lease → the epoch condition fails → deposition halt.
    await stealLease(storage, 2, 'successor');
    expect(
      await throwingRejectionOf(
        commitFencedEngineWriteAllowingPreconditionFailure(
          internals,
          null,
          [{ type: 'put', key: 'k2', value: new Uint8Array([3]) }],
          [],
        ),
      ),
    ).toThrow(/deposed/i);
    expect(internals.deposed).toBe(true);

    await waitForCondition(async () => getInternals(engine).disposed, {
      label: 'deposed engine torn down (precondition variant)',
    });
    storage[Symbol.dispose]?.();
  });
});

describe('#470 Step 2: fenced-write fan-out — behavior-level coverage', () => {
  it('idempotent start: same-epoch conflict resolves to the existing run; stale epoch halts', async () => {
    // The public idempotent-start contract through the fenced precondition path:
    // a same-epoch idempotency conflict still resolves to the existing run (return
    // the winner), while a stolen epoch halts instead of being misread as "already
    // exists" and silently moving on.
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
      ownership: 'lease',
      leaseTtl: '10m',
      leaseRenewInterval: '5m',
    });

    // Two starts with the same idempotency key → the second resolves to the first
    // run (epoch held, base-precondition conflict = legitimate "already exists").
    const first = await engine.start('deposition-waiter', null, { idempotencyKey: 'idem-key' });
    const second = await engine.start('deposition-waiter', null, { idempotencyKey: 'idem-key' });
    expect(second.id).toBe(first.id);
    expect(getInternals(engine).deposed).toBe(false);

    // Now a successor steals the lease, then a fresh idempotent start hits the stale
    // epoch → deposition halt, NOT a spurious idempotency resolution.
    await stealLease(storage, 2, 'successor');
    expect(
      await throwingRejectionOf(
        engine.start('deposition-waiter', null, { idempotencyKey: 'idem-key-2' }),
      ),
    ).toThrow(/deposed/i);
    expect(getInternals(engine).deposed).toBe(true);

    await waitForCondition(async () => getInternals(engine).disposed, {
      label: 'deposed engine torn down (idempotent start)',
    });
    storage[Symbol.dispose]?.();
  });

  it('suspend after deposition does not land (terminal/non-terminal advance is fenced)', async () => {
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
      ownership: 'lease',
      leaseTtl: '10m',
      leaseRenewInterval: '5m',
    });
    const handle = await engine.start('deposition-waiter', null, { id: 'suspend-run' });
    await waitForCondition(
      async () => (await storage.get(KEYS.checkpoint('suspend-run'))) !== null,
      {
        label: 'parked on signal',
      },
    );

    // Steal the lease, then suspend: the suspend state-commit is fenced and loses
    // its CAS, so the workflow record is NOT flipped to 'suspended'.
    await stealLease(storage, 2, 'successor');
    expect(await throwingRejectionOf(handle.suspend())).toThrow();

    const { decodeWorkflowState } = await import('./validation.ts');
    const raw = await storage.get(KEYS.workflow('suspend-run'));
    expect(decodeWorkflowState(raw!).status).not.toBe('suspended');
    expect(getInternals(engine).deposed).toBe(true);

    await waitForCondition(async () => getInternals(engine).disposed, {
      label: 'deposed engine torn down (suspend)',
    });
    storage[Symbol.dispose]?.();
  });

  it('deposition racing a normal asyncDispose does not double-tear-down and leaves the successor intact', async () => {
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
      ownership: 'lease',
      leaseTtl: '10m',
      leaseRenewInterval: '5m',
    });
    const internals = getInternals(engine);

    const warnings: string[] = [];
    const listener = (warning: Error): void => {
      warnings.push(warning.name);
    };
    process.on('warning', listener);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      await stealLease(storage, 2, 'successor');
      // Trigger deposition (sets the flag, schedules deferred teardown), then run a
      // normal asyncDispose in the same tick before the deferred teardown fires.
      expect(
        await throwingRejectionOf(
          commitFencedEngineWrite(
            internals,
            null,
            [{ type: 'put', key: KEYS.checkpoint('x'), value: new Uint8Array([1]) }],
            [],
            () => new Error('unused'),
          ),
        ),
      ).toThrow(/deposed/i);
      expect(internals.deposed).toBe(true);
      await engine[Symbol.asyncDispose]();
      // Let the deferred deposition teardown run; it must no-op (already disposed).
      // load-proof: negative window for a late rejection from an already disposed engine: load can only delay a rejection, never produce one earlier
      await new Promise((resolve) => setImmediate(resolve));
      // load-proof: negative window for a late rejection from an already disposed engine: load can only delay a rejection, never produce one earlier
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('warning', listener);
      process.off('unhandledRejection', onUnhandled);
    }

    expect(internals.disposed).toBe(true);
    expect(unhandled).toEqual([]);
    // The successor's lease is untouched (the deposed engine's release CAS-failed).
    expect(await readEpoch(storage)).toBe(2);
    expect(await readHolderId(storage)).toBe('successor');
    storage[Symbol.dispose]?.();
  });

  it('a fenced workflow-state commit composes the lease epoch with pending atomic side-effect conditions', async () => {
    // The fenced commit folds pending atomic side effects into the SAME batch and
    // composes their CAS conditions with the lease-epoch condition. A deposed engine
    // therefore loses one atomic compare-and-swap covering both — proving the
    // side-effect path is genuinely fenced (not committed unconditionally).
    const { stageAtomicWorkflowCommitSideEffects } = await import('./checkpoint-side-effects.ts');
    const { commitSelfWorkflowStateOperations } = await import('./storage-io.ts');
    const base = new BunSQLiteStorage(':memory:');
    const failedConditions: string[] = [];
    const storage: Storage = {
      capabilities: () => base.capabilities(),
      get: (key) => base.get(key),
      put: (key, value) => base.put(key, value),
      delete: (key) => base.delete(key),
      scan: (prefix, options) => base.scan(prefix, options),
      batch: (operations) => base.batch(operations),
      conditionalBatch: async (conditions, operations) => {
        const committed = await base.conditionalBatch(conditions, operations);
        if (!committed && conditions.some((c) => c.key === KEYS.leaseEpoch())) {
          failedConditions.push(...conditions.map((c) => c.key));
        }
        return committed;
      },
      [Symbol.dispose]: () => base[Symbol.dispose](),
    };
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
      ownership: 'lease',
      leaseTtl: '10m',
      leaseRenewInterval: '5m',
    });
    const internals = getInternals(engine);

    stageAtomicWorkflowCommitSideEffects(internals, 'sfx-run', {
      operations: [{ type: 'put', key: 'side-effect', value: new Uint8Array([9]) }],
      conditions: [{ key: 'side-effect', expectedValue: null }],
    });

    await stealLease(storage, 2, 'successor');
    const now = internals.options.getNow();
    expect(
      await throwingRejectionOf(
        commitSelfWorkflowStateOperations(
          internals,
          {
            id: 'sfx-run',
            type: 'deposition-waiter',
            status: 'running',
            input: null,
            createdAt: now,
            updatedAt: now,
          } as never,
          [{ type: 'put', key: KEYS.workflow('sfx-run'), value: new Uint8Array([1]) }],
          { includePendingAtomicSideEffects: true },
        ),
      ),
    ).toThrow(/deposed/i);

    // The failed CAS carried BOTH the side-effect condition AND the lease-epoch
    // condition — the side-effect write was genuinely fenced, not unconditioned.
    expect(failedConditions.includes('side-effect')).toBe(true);
    expect(failedConditions.includes(KEYS.leaseEpoch())).toBe(true);
    expect(internals.deposed).toBe(true);

    await waitForCondition(async () => getInternals(engine).disposed, {
      label: 'deposed engine torn down (side-effects)',
    });
    base[Symbol.dispose]();
  });

  it('a same-epoch side-effect precondition failure throws the lost-race error (not deposed)', async () => {
    // The fenced workflow-state commit's onLostRace path: a pending atomic
    // side-effect condition fails while the lease epoch is still held (no
    // successor). This is an ordinary lost race — it throws the precondition error
    // and the engine is NOT deposed.
    const { stageAtomicWorkflowCommitSideEffects } = await import('./checkpoint-side-effects.ts');
    const { commitSelfWorkflowStateOperations } = await import('./storage-io.ts');
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
      ownership: 'lease',
      leaseTtl: '10m',
      leaseRenewInterval: '5m',
    });
    const internals = getInternals(engine);

    // A side-effect condition that fails (require-absent on a present key) while the
    // lease epoch is intact — so the disambiguation re-read finds the held epoch
    // unchanged and the failure is the caller's lost-race error, not deposition.
    await storage.put('present-key', new Uint8Array([1]));
    stageAtomicWorkflowCommitSideEffects(internals, 'race-run', {
      operations: [{ type: 'put', key: 'race-effect', value: new Uint8Array([2]) }],
      conditions: [{ key: 'present-key', expectedValue: null }],
    });

    const now = internals.options.getNow();
    expect(
      await throwingRejectionOf(
        commitSelfWorkflowStateOperations(
          internals,
          {
            id: 'race-run',
            type: 'deposition-waiter',
            status: 'running',
            input: null,
            createdAt: now,
            updatedAt: now,
          } as never,
          [{ type: 'put', key: KEYS.workflow('race-run'), value: new Uint8Array([1]) }],
          { includePendingAtomicSideEffects: true },
        ),
      ),
    ).toThrow(/atomic side-effect precondition/);
    expect(internals.deposed).toBe(false);

    await engine[Symbol.asyncDispose]();
    storage[Symbol.dispose]?.();
  });

  it('a deposed engine does not drop a fired timer: the fenced cleanup is rejected so the durable timer survives for the successor (#563)', async () => {
    // End-to-end through the real Engine → Scheduler → commitFencedEngineWrite
    // wiring: the seam that caused #563. A deposed engine's scheduler still runs
    // briefly (teardown is deferred), so a fired timer's cleanup delete must be
    // fenced — otherwise it lands while the callback's fenced follow-up is
    // rejected, stranding durable state with no timer.
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-sleeper': sleeperWorkflow },
      ownership: 'lease',
      leaseTtl: '10m',
      leaseRenewInterval: '5m',
    });
    const internals = getInternals(engine);

    try {
      // Start the workflow; it parks on a durable `wf-deadline:` timer at epoch 1.
      await engine.start('deposition-sleeper', null, { id: 'deposed-sleeper' });
      const deadlineKeys = async (): Promise<string[]> => {
        const keys: string[] = [];
        for await (const [key] of storage.scan('wf-deadline:')) keys.push(key);
        return keys;
      };
      await waitForCondition(
        async () => {
          const keys = await deadlineKeys();
          return keys.length === 1;
        },
        { label: 'sleep timer armed at epoch 1' },
      );
      const armedKeys = await deadlineKeys();
      const armedKey = armedKeys[0]!;

      // A successor steals the lease (epoch 1 -> 2) and this engine is deposed —
      // set the flag directly (the same state the commit-path detection reaches;
      // mirrors the sticky-halt test) so the scheduler tick below runs while
      // deposed, deterministically, before the deferred teardown disposes it.
      await stealLease(storage, 2, 'successor');
      internals.deposed = true;

      // Fire the timer well past its fireAt. The resume callback's fenced
      // checkpoint loses its CAS (deposed) and is swallowed at the turn boundary,
      // so onTimerFired returns normally and the scheduler reaches the cleanup
      // delete — which is now fenced and therefore ALSO rejected.
      await internals.scheduler.tick(internals.options.getNow() + 2 * 60 * 60 * 1000);

      // The durable timer SURVIVES: a deposed engine could not delete it, so the
      // successor that recovers this store finds the timer and re-drives the sleep.
      const survivors = await deadlineKeys();
      expect(survivors).toContain(armedKey);
    } finally {
      // The engine is deposed; disposing it is a no-op lease release (the CAS
      // guard fails silently), so await it directly like the sibling deposition
      // test above — a throw here would be a real teardown regression, not
      // something to swallow.
      await engine[Symbol.asyncDispose]();
      storage[Symbol.dispose]?.();
    }
  });
});

describe('fired-timer cleanup under ownership: lease', () => {
  it('reports a cleanup commit that loses a precondition race while the lease is still held, and keeps the timer', async () => {
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-sleeper': sleeperWorkflow },
      ownership: 'lease',
      leaseTtl: '10m',
      leaseRenewInterval: '5m',
    });
    const internals = getInternals(engine);
    const consoleError = spyOn(console, 'error').mockImplementation(() => {});

    try {
      await engine.start('deposition-sleeper', null, { id: 'raced-sleeper' });
      const deadlineKeys = async (): Promise<string[]> => {
        const keys: string[] = [];
        for await (const [key] of storage.scan('wf-deadline:')) keys.push(key);
        return keys;
      };
      await waitForCondition(
        async () => {
          const keys = await deadlineKeys();
          return keys.length === 1;
        },
        { label: 'sleep timer armed' },
      );
      const armedKeys = await deadlineKeys();
      const armedKey = armedKeys[0]!;

      // The cleanup commit reports a lost compare-and-swap although the lease epoch it is
      // conditioned on is unchanged, as a write that lost a race to something other than a
      // successor would: not a deposition, so the engine keeps running.
      const commit = storage.conditionalBatch.bind(storage);
      storage.conditionalBatch = async (conditions, operations) =>
        operations.some((operation) => operation.type === 'delete' && operation.key === armedKey)
          ? false
          : commit(conditions, operations);

      await internals.scheduler.tick(internals.options.getNow() + 2 * 60 * 60 * 1000);

      expect(consoleError).toHaveBeenCalledWith(
        'Failed to delete timer keys for processed scheduler tick:',
        new Error('Timer cleanup lost its fenced CAS race'),
      );
      expect(internals.deposed).toBe(false);
      expect(await deadlineKeys()).toContain(armedKey);
    } finally {
      consoleError.mockRestore();
      await engine[Symbol.asyncDispose]();
      storage[Symbol.dispose]?.();
    }
  });
});

describe('engine-generated workflow writes that lose a precondition race under ownership: lease', () => {
  /** An engine whose lease is held, and a hook that makes chosen commits report a lost race. */
  async function createRacingEngine() {
    const storage = new BunSQLiteStorage(':memory:');
    const engine = await Engine.create({
      storage,
      workflows: { 'deposition-waiter': waiterWorkflow },
      ownership: 'lease',
      leaseTtl: '10m',
      leaseRenewInterval: '5m',
    });
    const commit = storage.conditionalBatch.bind(storage);
    let loseWhen: (operations: BatchOperation[]) => boolean = () => false;
    storage.conditionalBatch = async (conditions, operations) =>
      loseWhen(operations) ? false : commit(conditions, operations);
    return {
      storage,
      engine,
      loseCommitsWhen(predicate: (operations: BatchOperation[]) => boolean) {
        loseWhen = predicate;
      },
      async close() {
        await engine[Symbol.asyncDispose]();
        storage[Symbol.dispose]?.();
      },
    };
  }

  const writesWorkflowRecord = (workflowId: string) => (operations: BatchOperation[]) =>
    operations.some(
      (operation) => operation.type === 'put' && operation.key === KEYS.workflow(workflowId),
    );

  it('rejects a resume whose commit loses the race while the lease is still held', async () => {
    const racing = await createRacingEngine();
    try {
      await racing.engine.start('deposition-waiter', null, { id: 'raced-resume' });
      await racing.engine.suspend('raced-resume');
      racing.loseCommitsWhen(writesWorkflowRecord('raced-resume'));

      const failure = await rejectionOf(racing.engine.resume('raced-resume'));

      expect(failure).toEqual(new Error('Resume of workflow "raced-resume" lost its CAS race.'));
      expect(getInternals(racing.engine).deposed).toBe(false);
    } finally {
      await racing.close();
    }
  });
});

/**
 * ADR 0002 (MultiEngine per-workflow ownership): the two new per-workflow
 * warning types and their injectable emission seam. Unlike the deposition
 * tests above, these are pure-value unit tests — no engine or storage is
 * involved yet, since claim renewal and `wakeOwnershipCheck` (the real call
 * sites for these emitters) land in a later stage. What is covered here is
 * that the emitted object carries the right structured fields, that the
 * default emission path really is `process.emitWarning(warning)`, and that
 * the injected seam lets a caller assert on the emitted instance
 * deterministically instead of scraping `process`'s global `warning` event.
 */
describe('ADR 0002 workflow-lease warnings', () => {
  describe('WeftWorkflowClaimLostWarning', () => {
    it('carries workflowId and a stable warning name', () => {
      const warning = new WeftWorkflowClaimLostWarning('wf-1');
      expect(warning).toBeInstanceOf(Error);
      expect(warning.workflowId).toBe('wf-1');
      expect(warning.name).toBe(WORKFLOW_CLAIM_LOST_WARNING_NAME);
      expect(warning.message).toContain('wf-1');
    });
  });

  describe('WeftWorkflowWakeDiscardedWarning', () => {
    it('carries workflowId, wakeKind, and a stable warning name', () => {
      const warning = new WeftWorkflowWakeDiscardedWarning('wf-2', 'signal');
      expect(warning).toBeInstanceOf(Error);
      expect(warning.workflowId).toBe('wf-2');
      expect(warning.wakeKind).toBe('signal');
      expect(warning.name).toBe(WORKFLOW_WAKE_DISCARDED_WARNING_NAME);
      expect(warning.message).toContain('wf-2');
      expect(warning.message).toContain('signal');
    });

    it.each([
      'sleep',
      'wait-condition',
      'signal',
      'async-activity',
      'child-completion',
      'inline-macrotask-drive',
    ] as const)('accepts wakeKind %s', (wakeKind) => {
      const warning = new WeftWorkflowWakeDiscardedWarning('wf-3', wakeKind);
      expect(warning.wakeKind).toBe(wakeKind);
    });
  });

  describe('emitWorkflowClaimLostWarning', () => {
    it('invokes the injected seam with a WeftWorkflowClaimLostWarning instance', () => {
      const emitted: Error[] = [];
      emitWorkflowClaimLostWarning('wf-1', (warning) => {
        emitted.push(warning);
      });
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toBeInstanceOf(WeftWorkflowClaimLostWarning);
      expect((emitted[0] as WeftWorkflowClaimLostWarning).workflowId).toBe('wf-1');
    });

    it('defaults to process.emitWarning(warning) when no seam is injected', () => {
      const captured: unknown[] = [];
      const originalEmitWarning = process.emitWarning;
      // process.emitWarning is a Bun/Node global with several overloads; the
      // default seam calls it with a single Error argument, which is the
      // overload this stub captures.
      process.emitWarning = (warning: unknown) => {
        captured.push(warning);
      };
      try {
        emitWorkflowClaimLostWarning('wf-default');
      } finally {
        process.emitWarning = originalEmitWarning;
      }
      expect(captured).toHaveLength(1);
      expect(captured[0]).toBeInstanceOf(WeftWorkflowClaimLostWarning);
      expect((captured[0] as WeftWorkflowClaimLostWarning).workflowId).toBe('wf-default');
      expect((captured[0] as WeftWorkflowClaimLostWarning).name).toBe(
        WORKFLOW_CLAIM_LOST_WARNING_NAME,
      );
    });
  });

  describe('emitWorkflowWakeDiscardedWarning', () => {
    it('invokes the injected seam with a WeftWorkflowWakeDiscardedWarning instance', () => {
      const emitted: Error[] = [];
      emitWorkflowWakeDiscardedWarning('wf-2', 'child-completion', (warning) => {
        emitted.push(warning);
      });
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toBeInstanceOf(WeftWorkflowWakeDiscardedWarning);
      const warning = emitted[0] as WeftWorkflowWakeDiscardedWarning;
      expect(warning.workflowId).toBe('wf-2');
      expect(warning.wakeKind).toBe('child-completion');
    });

    it('defaults to process.emitWarning(warning) when no seam is injected', () => {
      const captured: unknown[] = [];
      const originalEmitWarning = process.emitWarning;
      process.emitWarning = (warning: unknown) => {
        captured.push(warning);
      };
      try {
        emitWorkflowWakeDiscardedWarning('wf-default', 'async-activity');
      } finally {
        process.emitWarning = originalEmitWarning;
      }
      expect(captured).toHaveLength(1);
      expect(captured[0]).toBeInstanceOf(WeftWorkflowWakeDiscardedWarning);
      const warning = captured[0] as WeftWorkflowWakeDiscardedWarning;
      expect(warning.workflowId).toBe('wf-default');
      expect(warning.wakeKind).toBe('async-activity');
      expect(warning.name).toBe(WORKFLOW_WAKE_DISCARDED_WARNING_NAME);
    });
  });
});
