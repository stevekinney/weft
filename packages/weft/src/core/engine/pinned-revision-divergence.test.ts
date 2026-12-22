/**
 * A run pinned to a worker deployment build is refused, in process, when this engine's registered
 * code is not the revision that build declares (COR-3120). Every divergent case restarts a fresh
 * `Engine` on the same `MemoryStorage` with a redeployed definition whose `description` alone
 * changed, so the revision differs and the workflow version does not.
 */
import { describe, expect, it, spyOn } from 'bun:test';

import {
  MemoryStorage,
  type BatchOperation,
  type ConditionalBatchCondition,
} from '../../embedded/storage/src/index.ts';
import { rejectionOf } from '../../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { waitUntil } from '../../../test-support/embedded/testing/src/wait-until.ts';
import { KEYS } from '../../storage/keys.ts';
import { DEPLOYMENT, buildManifest } from '../../worker/deployment-build-fixture.test-support.ts';
import { WorkerDeploymentCatalog } from '../../worker/deployment-routing.ts';
import { deserializeCheckpoint } from '../checkpoint/serialization.ts';
import { decode, encode } from '../codec.ts';
import { WorkflowRecoverySkippedEvent } from '../events.ts';
import { workflowSource } from '../source/index.ts';
import { activity, workflow, type WorkflowContext, type WorkflowState } from '../types.ts';
import { createWorkflowLogStore } from '../workflow-log-store.ts';
import { ensureWorkflowCatalogReady } from './catalog-readiness.ts';
import { deriveWorkflowDefinitionRevision } from './definition-revision.ts';
import { ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING, Engine } from './index.ts';
import { getInternals } from './internals.ts';
import { assertResumedRunMatchesWorkerBinding } from './pinned-revision-guard.ts';
import { PinnedWorkflowRevisionDivergedError } from './revision-errors.ts';

const TYPE = 'pinned-divergence';

/**
 * Memory storage that runs `beforeCommit` once, in front of the next conditional batch: whatever
 * that does lands after the code under test has read its state and before its commit.
 */
class HeldCommitStorage extends MemoryStorage {
  beforeCommit: (() => Promise<void>) | undefined;

  override async conditionalBatch(
    conditions: ConditionalBatchCondition[],
    operations: BatchOperation[],
    deadline?: number,
  ): Promise<boolean> {
    const hold = this.beforeCommit;
    this.beforeCommit = undefined;
    if (hold !== undefined) await hold();
    return super.conditionalBatch(conditions, operations, deadline);
  }
}

/** `bumped` changes only the workflow version. */
type Variant = 'a' | 'b' | 'bumped';
type Wait = 'signal' | 'sleep' | 'none' | 'fail';

/** Where each engine's body ran: the variant that ran it, once per invocation. */
type BodyLog = Variant[];

function definitionFor(
  variant: Variant,
  log: BodyLog,
  options: { pinned?: boolean; wait?: Wait } = {},
) {
  const wait = options.wait ?? 'signal';
  return workflow({
    name: TYPE,
    version: variant === 'bumped' ? '2.0.0' : '1.0.0',
    ...(variant === 'b' && { description: 'redeployed' }),
    ...(options.pinned !== false && { workerVersioningPolicy: { mode: 'pinned' as const } }),
  }).execute(async function* (ctx: WorkflowContext) {
    log.push(variant);
    if (wait === 'sleep') {
      yield* ctx.sleep(1_000);
      return 'done:slept';
    }
    if (wait === 'none') return 'done:immediately';
    const value = yield* ctx.waitForSignal<string>('go');
    if (wait === 'fail') throw new Error('the step failed');
    return `done:${value}`;
  });
}

/** What `recoverAll()` reported about the runs it skipped on `engine`, as they arrive. */
function recoverySkippedBy(engine: Engine) {
  const skipped: { workflowId: string; workflowType: string; reason: string }[] = [];
  engine.addEventListener(WorkflowRecoverySkippedEvent.type, (event) => {
    const { workflowId, workflowType, reason } = event;
    skipped.push({ workflowId, workflowType, reason });
  });
  return skipped;
}

/** The distinct variants whose body ran: a resumed body replays, so a count says nothing. */
function ranOn(log: BodyLog): Variant[] {
  return [...new Set(log)];
}

async function readState(storage: MemoryStorage, id: string): Promise<WorkflowState> {
  const bytes = await storage.get(KEYS.workflow(id));
  if (bytes === null) throw new Error(`Expected stored workflow state for ${id}`);
  return decode(bytes) as WorkflowState;
}

async function statusOf(storage: MemoryStorage, id: string): Promise<string> {
  const state = await readState(storage, id);
  return state.status;
}

/** The revision `engine` registered for the type. */
async function registeredRevisionOf(engine: Engine): Promise<string> {
  const revisions = await engine.workflows.listRevisions(TYPE);
  const revision = revisions[0]?.manifest.revision;
  if (revision === undefined) throw new Error(`Expected ${TYPE} to have a registered revision`);
  return revision;
}

async function snapshot(storage: MemoryStorage): Promise<[string, string][]> {
  const entries: [string, string][] = [];
  for await (const [key, value] of storage.scan('')) {
    entries.push([key, Buffer.from(value).toString('base64')]);
  }
  return entries.toSorted(([left], [right]) => (left < right ? -1 : 1));
}

/** A ready, fully routed build of the deployment that declares `revision` for the type. */
async function routeBuild(
  storage: MemoryStorage,
  revision: string,
  type: string = TYPE,
): Promise<void> {
  const manifest = buildManifest(revision, 'build-1', type);
  const catalog = new WorkerDeploymentCatalog(storage);
  await catalog.registerVersion({
    deploymentName: DEPLOYMENT,
    buildId: 'build-1',
    artifactDigest: manifest.deployment.artifactDigest,
    manifestDigest: 'sha256:manifest-build-1',
    manifest,
    state: 'ready',
    firstSeenAt: 1,
  });
  await catalog.setRouting({
    deploymentName: DEPLOYMENT,
    currentBuildId: 'build-1',
    rampBasisPoints: 10_000,
    updatedAt: 1,
  });
}

/**
 * Starts pinned run `id` on revision A against a build that declares A. It parks on `wait`, or
 * completes when `wait` is `none`. The engine that started it is gone when this returns.
 */
async function seedPinnedRun(storage: MemoryStorage, id: string, wait: Wait): Promise<string> {
  const revision = await deriveWorkflowDefinitionRevision(definitionFor('a', []));
  await routeBuild(storage, revision);
  await using original = await Engine.create({
    storage,
    workflows: { [TYPE]: definitionFor('a', [], { wait }) },
    recover: false,
  });
  const handle = await original.start(TYPE, null, { id });
  if (wait === 'none') await handle.result();
  else await waitUntil(async () => (await storage.get(KEYS.checkpoint(id))) !== null);
  if (wait === 'fail') {
    await handle.signal('go', 'x');
    await rejectionOf(handle.result());
  }
  const state = await readState(storage, id);
  expect(state.workerBinding?.current.workflowRevision).toBe(revision);
  return revision;
}

async function redeployedEngine(
  storage: MemoryStorage,
  variant: Variant,
  log: BodyLog,
  options: { pinned?: boolean; wait?: Wait } = {},
): Promise<Engine> {
  const engine = new Engine({ storage });
  engine.register(definitionFor(variant, log, options));
  await ensureWorkflowCatalogReady(engine);
  return engine;
}

/** Asserts and narrows to the refusal under test. */
async function refusalOf(promise: Promise<unknown>): Promise<PinnedWorkflowRevisionDivergedError> {
  const error = await rejectionOf(promise);
  if (!(error instanceof PinnedWorkflowRevisionDivergedError)) {
    throw new Error(`Expected PinnedWorkflowRevisionDivergedError, got ${String(error)}`, {
      cause: error,
    });
  }
  return error;
}

describe('pinned run code divergence under inline execution (COR-3120)', () => {
  describe('start', () => {
    it('starts and completes a pinned run whose registered revision matches its build', async () => {
      const storage = new MemoryStorage();
      const log: BodyLog = [];
      const revision = await deriveWorkflowDefinitionRevision(definitionFor('a', log));
      await routeBuild(storage, revision);
      await using engine = await redeployedEngine(storage, 'a', log);

      const handle = await engine.start(TYPE, null, { id: 'start-matches' });
      await handle.signal('go', 'x');

      expect(await handle.result()).toBe('done:x');
      expect(log).toEqual(['a']);
    });

    it('refuses a start-new restart that would inherit a binding for another revision, before any code runs', async () => {
      const storage = new MemoryStorage();
      const revisionA = await seedPinnedRun(storage, 'start-diverges', 'none');
      const log: BodyLog = [];
      await using engine = await redeployedEngine(storage, 'b', log, { wait: 'none' });
      const revisionB = await registeredRevisionOf(engine);
      expect(revisionB).not.toBe(revisionA);
      const before = await snapshot(storage);

      const refusal = await refusalOf(
        engine.start(TYPE, null, { id: 'start-diverges', onTerminalConflict: 'start-new' }),
      );

      expect(refusal.boundRevision).toBe(revisionA);
      expect(refusal.registeredRevision).toBe(revisionB);
      expect(refusal.message).toContain(revisionA);
      expect(refusal.message).toContain(revisionB);
      expect(log).toEqual([]);
      expect(await statusOf(storage, 'start-diverges')).toBe('completed');
      expect(await snapshot(storage)).toEqual(before);
    });
  });

  describe('recovery after a redeploy', () => {
    it('resumes and completes a run whose registered revision matches its build', async () => {
      const storage = new MemoryStorage();
      await seedPinnedRun(storage, 'recover-matches', 'signal');
      const log: BodyLog = [];
      await using engine = await redeployedEngine(storage, 'a', log);

      const handles = await engine.recoverAll();
      expect(handles.map((handle) => handle.id)).toEqual(['recover-matches']);
      await handles[0]!.signal('go', 'x');

      expect(await handles[0]!.result()).toBe('done:x');
      expect(ranOn(log)).toEqual(['a']);
    });

    it('isolates a divergent run without running code or marking it failed, reports it, and recovers it once a matching build registers', async () => {
      const storage = new MemoryStorage();
      const revisionA = await seedPinnedRun(storage, 'recover-diverges', 'signal');
      const log: BodyLog = [];
      const recovered: string[] = [];
      {
        await using divergent = await redeployedEngine(storage, 'b', log);
        const revisionB = await registeredRevisionOf(divergent);
        const skipped = recoverySkippedBy(divergent);
        const before = await snapshot(storage);

        const handles = await divergent.recoverAll({
          onRecoveredWorkflow: (info) => {
            recovered.push(info.workflowId);
          },
        });

        expect(handles).toEqual([]);
        expect(skipped).toEqual([
          {
            workflowId: 'recover-diverges',
            workflowType: TYPE,
            reason: 'pinned-revision-diverged',
          },
        ]);
        expect(recovered).toEqual([]);
        expect(log).toEqual([]);
        expect(await statusOf(storage, 'recover-diverges')).toBe('running');
        expect(await snapshot(storage)).toEqual(before);

        const refusal = await refusalOf(divergent.resume('recover-diverges'));
        expect(refusal.workflowId).toBe('recover-diverges');
        expect(refusal.boundRevision).toBe(revisionA);
        expect(refusal.registeredRevision).toBe(revisionB);
        expect(refusal.buildId).toBe('build-1');
      }

      await using matching = await redeployedEngine(storage, 'a', log);
      const handles = await matching.recoverAll();
      expect(handles.map((handle) => handle.id)).toEqual(['recover-diverges']);
      await handles[0]!.signal('go', 'x');
      expect(await handles[0]!.result()).toBe('done:x');
      expect(ranOn(log)).toEqual(['a']);
    });
  });

  describe('recovery with other runs on the engine', () => {
    const PLAIN = 'plain-type';

    function plainDefinition() {
      return workflow({ name: PLAIN, version: '1.0.0' }).execute(async function* (ctx) {
        const value = yield* ctx.waitForSignal<string>('go');
        return `plain:${value}`;
      });
    }

    /** Parks `a-diverged` (pinned, to be redeployed) and `b-plain` (no pin, unchanged). */
    async function seedBoth(storage: MemoryStorage): Promise<void> {
      await routeBuild(storage, await deriveWorkflowDefinitionRevision(definitionFor('a', [])));
      await using original = await Engine.create({
        storage,
        workflows: { [TYPE]: definitionFor('a', []), [PLAIN]: plainDefinition() },
        recover: false,
      });
      await original.start(TYPE, null, { id: 'a-diverged' });
      await original.start(PLAIN, null, { id: 'b-plain' });
      for (const id of ['a-diverged', 'b-plain']) {
        await waitUntil(async () => (await storage.get(KEYS.checkpoint(id))) !== null);
      }
    }

    it('recovers the runs after a divergent one in scan order, which stays recoverable by a matching build', async () => {
      const storage = new MemoryStorage();
      await seedBoth(storage);
      const log: BodyLog = [];
      {
        await using divergent = new Engine({ storage });
        divergent.register(definitionFor('b', log));
        divergent.register(plainDefinition());
        await ensureWorkflowCatalogReady(divergent);
        const skipped = recoverySkippedBy(divergent);
        const stored = await storage.get(KEYS.workflow('a-diverged'));
        const checkpoint = await storage.get(KEYS.checkpoint('a-diverged'));

        const handles = await divergent.recoverAll();

        expect(handles.map((handle) => handle.id)).toEqual(['b-plain']);
        expect(skipped.map((entry) => entry.workflowId)).toEqual(['a-diverged']);
        await handles[0]!.signal('go', 'x');
        expect(await handles[0]!.result()).toBe('plain:x');
        expect(log).toEqual([]);
        expect(await storage.get(KEYS.workflow('a-diverged'))).toEqual(stored);
        expect(await storage.get(KEYS.checkpoint('a-diverged'))).toEqual(checkpoint);
      }

      await using matching = await redeployedEngine(storage, 'a', log);
      const handles = await matching.recoverAll();
      expect(handles.map((handle) => handle.id)).toEqual(['a-diverged']);
      await handles[0]!.signal('go', 'y');
      expect(await handles[0]!.result()).toBe('done:y');
    });

    it('refuses a pinned run whose workflow version alone changed, instead of failing it with VersionMismatchError', async () => {
      const storage = new MemoryStorage();
      await seedPinnedRun(storage, 'version-bumped', 'signal');
      const log: BodyLog = [];
      await using engine = await redeployedEngine(storage, 'bumped', log);
      const skipped = recoverySkippedBy(engine);
      const before = await snapshot(storage);

      const handles = await engine.recoverAll();
      await refusalOf(engine.resume('version-bumped'));

      expect(handles).toEqual([]);
      expect(skipped.map((entry) => entry.reason)).toEqual(['pinned-revision-diverged']);
      expect(log).toEqual([]);
      expect(await statusOf(storage, 'version-bumped')).toBe('running');
      expect(await snapshot(storage)).toEqual(before);
    });
  });

  describe('resume', () => {
    it('refuses to resume a divergent run that a signal is waiting for, and leaves the signal buffered', async () => {
      const storage = new MemoryStorage();
      await seedPinnedRun(storage, 'resume-signal', 'signal');
      const log: BodyLog = [];
      await using engine = await redeployedEngine(storage, 'b', log);
      await engine.signal('resume-signal', 'go', 'x');
      const before = await snapshot(storage);

      await refusalOf(engine.resume('resume-signal'));

      expect(log).toEqual([]);
      expect(await statusOf(storage, 'resume-signal')).toBe('running');
      expect(await snapshot(storage)).toEqual(before);
    });

    it('refuses to resume a divergent run whose timer is due', async () => {
      const storage = new MemoryStorage();
      await seedPinnedRun(storage, 'resume-timer', 'sleep');
      const log: BodyLog = [];
      let now = Date.now();
      const engine = new Engine({ storage, getNow: () => now });
      using _disposal = engine;
      engine.register(definitionFor('b', log, { wait: 'sleep' }));
      await ensureWorkflowCatalogReady(engine);
      now += 60_000;
      const before = await snapshot(storage);

      await refusalOf(engine.resume('resume-timer'));

      expect(log).toEqual([]);
      expect(await statusOf(storage, 'resume-timer')).toBe('running');
      expect(await snapshot(storage)).toEqual(before);
    });

    it('resumes a run whose registered revision matches its build after a timer is due', async () => {
      const storage = new MemoryStorage();
      await seedPinnedRun(storage, 'resume-timer-matches', 'sleep');
      const log: BodyLog = [];
      let now = Date.now();
      const engine = new Engine({ storage, getNow: () => now });
      using _disposal = engine;
      engine.register(definitionFor('a', log, { wait: 'sleep' }));
      await ensureWorkflowCatalogReady(engine);
      now += 60_000;

      const handle = await engine.resume('resume-timer-matches');

      expect(await handle.result()).toBe('done:slept');
    });
  });

  describe('retry of a failed run', () => {
    it('reactivates and resumes a failed run whose registered revision matches its build', async () => {
      const storage = new MemoryStorage();
      await seedPinnedRun(storage, 'retry-matches', 'fail');
      const log: BodyLog = [];
      await using engine = await redeployedEngine(storage, 'a', log, { wait: 'fail' });

      const outcome = await engine.retryFailed('retry-matches');

      expect(outcome.status).toBe('retried');
      expect(ranOn(log)).toEqual(['a']);
    });

    it('refuses retryFailed on a divergent engine before reactivating, and leaves the run failed', async () => {
      const storage = new MemoryStorage();
      await seedPinnedRun(storage, 'retry-diverges', 'fail');
      const log: BodyLog = [];
      await using engine = await redeployedEngine(storage, 'b', log, { wait: 'fail' });
      const before = await snapshot(storage);

      await refusalOf(engine.retryFailed('retry-diverges'));

      expect(log).toEqual([]);
      expect(await statusOf(storage, 'retry-diverges')).toBe('failed');
      expect(await snapshot(storage)).toEqual(before);
    });

    it('reports the refusal for retryFailedAll on a divergent engine and leaves the run failed', async () => {
      const storage = new MemoryStorage();
      const revisionA = await seedPinnedRun(storage, 'retry-all-diverges', 'fail');
      const log: BodyLog = [];
      await using engine = await redeployedEngine(storage, 'b', log, { wait: 'fail' });
      const before = await snapshot(storage);

      const result = await engine.retryFailedAll({ status: 'failed' });

      expect(result.retried).toBe(0);
      expect(result.errors.map((entry) => entry.id)).toEqual(['retry-all-diverges']);
      expect(result.errors[0]?.error).toContain(revisionA);
      expect(log).toEqual([]);
      expect(await statusOf(storage, 'retry-all-diverges')).toBe('failed');
      expect(await snapshot(storage)).toEqual(before);
    });
  });

  describe('delayed start', () => {
    const START_AT = 1_000;
    const DUE = START_AT + 5_000;

    /** Starts pinned run `id` on revision A, due at `DUE`; the engine is gone when this returns. */
    async function seedDelayedRun(storage: MemoryStorage, id: string): Promise<void> {
      const revision = await deriveWorkflowDefinitionRevision(definitionFor('a', []));
      await routeBuild(storage, revision);
      using original = new Engine({ storage, getNow: () => START_AT });
      original.register(definitionFor('a', [], { wait: 'none' }));
      await original.start(TYPE, null, { id, startAt: DUE });
      expect(await statusOf(storage, id)).toBe('pending');
    }

    async function engineAt(storage: MemoryStorage, variant: Variant, log: BodyLog) {
      const engine = new Engine({ storage, getNow: () => DUE });
      engine.register(definitionFor(variant, log, { wait: 'none' }));
      await ensureWorkflowCatalogReady(engine);
      return engine;
    }

    it('starts a due pinned run whose registered revision matches its build', async () => {
      const storage = new MemoryStorage();
      await seedDelayedRun(storage, 'delayed-matches');
      const log: BodyLog = [];
      await using engine = await engineAt(storage, 'a', log);

      await engine.scheduler.tick(DUE);

      expect(await engine.getHandle('delayed-matches').result()).toBe('done:immediately');
    });

    /** When run `id`'s delayed-start timer is due, read through its index as a cancel would. */
    async function timerFireAt(storage: MemoryStorage, id: string): Promise<number> {
      const indexBytes = await storage.get(`timer-idx:delayed-start:${id}`);
      if (indexBytes === null) throw new Error(`Expected a timer index for ${id}`);
      const timerBytes = await storage.get(decode(indexBytes) as string);
      if (timerBytes === null) throw new Error(`Expected a stored timer for ${id}`);
      const timer = decode(timerBytes) as { fireAt: number };
      return timer.fireAt;
    }

    /** Copies pending run `sourceId` as `id`, with its own state and due timer. */
    async function cloneDelayedRun(
      storage: MemoryStorage,
      sourceId: string,
      id: string,
    ): Promise<void> {
      const stateBytes = await storage.get(KEYS.workflow(sourceId));
      const timerBytes = await storage.get(KEYS.delayedStart(DUE, sourceId));
      const checkpointBytes = await storage.get(KEYS.checkpoint(sourceId));
      if (stateBytes === null || timerBytes === null || checkpointBytes === null) {
        throw new Error(`Expected ${sourceId}`);
      }
      const checkpoint = { ...(decode(checkpointBytes) as object), workflowId: id };
      const timer = {
        ...(decode(timerBytes) as object),
        id: `delayed-start:${id}`,
        workflowId: id,
      };
      await storage.batch([
        {
          type: 'put',
          key: KEYS.workflow(id),
          value: encode({ ...(decode(stateBytes) as object), id }),
        },
        { type: 'put', key: KEYS.checkpoint(id), value: encode(checkpoint) },
        { type: 'put', key: KEYS.delayedStart(DUE, id), value: encode(timer) },
        {
          type: 'put',
          key: `timer-idx:delayed-start:${id}`,
          value: encode(KEYS.delayedStart(DUE, id)),
        },
      ]);
    }

    it('does not start a due run on a divergent engine, leaves it pending without logging, and a matching engine starts it', async () => {
      const storage = new MemoryStorage();
      await seedDelayedRun(storage, 'delayed-diverges');
      const log: BodyLog = [];
      const logged = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const stateBefore = await storage.get(KEYS.workflow('delayed-diverges'));
        let retriedAt: number;
        {
          await using divergent = await engineAt(storage, 'b', log);

          await divergent.scheduler.tick(DUE);
          await divergent.scheduler.tick(DUE);

          expect(log).toEqual([]);
          expect(logged).not.toHaveBeenCalled();
          expect(await statusOf(storage, 'delayed-diverges')).toBe('pending');
          expect(await storage.get(KEYS.workflow('delayed-diverges'))).toEqual(stateBefore);
          retriedAt = await timerFireAt(storage, 'delayed-diverges');
          expect(retriedAt).toBeGreaterThan(DUE);
        }

        await using matching = await engineAt(storage, 'a', log);
        const handles = await matching.recoverAll();
        await matching.scheduler.tick(retriedAt);

        expect(handles.map((handle) => handle.id)).toEqual(['delayed-diverges']);
        expect(await handles[0]!.result()).toBe('done:immediately');
        expect(ranOn(log)).toEqual(['a']);
      } finally {
        logged.mockRestore();
      }
    });

    it('moves past more divergent due delayed starts than one scan reads, so a matching run behind them still starts', async () => {
      const storage = new MemoryStorage();
      await seedDelayedRun(storage, 'divergent-0000');
      // One scan reads 1,000 due delayed starts. These sort ahead of the matching run below.
      const DIVERGENT_RUNS = 1_001;
      await Promise.all(
        Array.from({ length: DIVERGENT_RUNS - 1 }, (_, index) =>
          cloneDelayedRun(
            storage,
            'divergent-0000',
            `divergent-${String(index + 1).padStart(4, '0')}`,
          ),
        ),
      );
      const log: BodyLog = [];
      const logged = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        let now = START_AT;
        await using engine = new Engine({ storage, getNow: () => now });
        engine.register(definitionFor('b', log, { wait: 'none' }));
        engine.register(
          workflow({ name: 'plain-delayed', version: '1.0.0' }).execute(async function* () {
            return 'plain:done';
          }),
        );
        await ensureWorkflowCatalogReady(engine);
        await engine.start('plain-delayed', null, { id: 'z-matching', startAt: DUE });
        const firstState = await storage.get(KEYS.workflow('divergent-0000'));
        now = DUE;

        // Two scans read every due entry once: the second one gets past the first scan's 1,000.
        await engine.scheduler.tick(DUE);
        await engine.scheduler.tick(DUE);

        expect(await statusOf(storage, 'z-matching')).not.toBe('pending');
        expect(await engine.getHandle('z-matching').result()).toBe('plain:done');
        expect(log).toEqual([]);
        expect(logged).not.toHaveBeenCalled();
        expect(await statusOf(storage, 'divergent-0000')).toBe('pending');
        expect(await storage.get(KEYS.workflow('divergent-0000'))).toEqual(firstState);
        expect(await timerFireAt(storage, 'divergent-1000')).toBeGreaterThan(DUE);
      } finally {
        logged.mockRestore();
      }
    });

    /** Every delayed-start timer and timer index left in storage. */
    async function timerEntries(storage: MemoryStorage): Promise<string[]> {
      const entries = await snapshot(storage);
      return entries
        .map(([key]) => key)
        .filter((key) => key.startsWith('wf-delayed:') || key.startsWith('timer-idx:'));
    }

    it('writes nothing when the run is cancelled between the deferral reading it and committing', async () => {
      const storage = new HeldCommitStorage();
      await seedDelayedRun(storage, 'delayed-cancelled');
      const log: BodyLog = [];
      await using engine = await engineAt(storage, 'b', log);
      let cancelled = false;
      storage.beforeCommit = async () => {
        await engine.cancel('delayed-cancelled');
        cancelled = true;
      };

      await engine.scheduler.tick(DUE);

      expect(cancelled).toBe(true);
      expect(await statusOf(storage, 'delayed-cancelled')).toBe('cancelled');
      expect(await timerEntries(storage)).toEqual([]);
      expect(log).toEqual([]);
    });

    it('leaves a same-id replacement intact when it commits between the deferral reading and committing', async () => {
      const storage = new HeldCommitStorage();
      await seedDelayedRun(storage, 'delayed-replaced');
      const log: BodyLog = [];
      const LATER = DUE + 60_000;
      let now = DUE;
      const engine = new Engine({ storage, getNow: () => now });
      using _disposal = engine;
      engine.register(definitionFor('b', log, { wait: 'none' }));
      engine.register(
        workflow({ name: 'plain-delayed', version: '1.0.0' }).execute(async function* () {
          return 'plain:done';
        }),
      );
      await ensureWorkflowCatalogReady(engine);
      let replaced = false;
      storage.beforeCommit = async () => {
        await engine.cancel('delayed-replaced');
        await engine.start('plain-delayed', null, {
          id: 'delayed-replaced',
          startAt: LATER,
          onTerminalConflict: 'start-new',
        });
        replaced = true;
      };

      await engine.scheduler.tick(DUE);

      expect(replaced).toBe(true);
      const left = await timerEntries(storage);
      expect(left.toSorted()).toEqual([
        'timer-idx:delayed-start:delayed-replaced',
        KEYS.delayedStart(LATER, 'delayed-replaced'),
      ]);
      expect(await timerFireAt(storage, 'delayed-replaced')).toBe(LATER);

      // Not before its own due time, whatever the divergent deferral would have scheduled.
      now = DUE + 10_001;
      await engine.scheduler.tick(now);
      expect(await statusOf(storage, 'delayed-replaced')).toBe('pending');

      now = LATER;
      await engine.scheduler.tick(now);
      expect(await engine.getHandle('delayed-replaced').result()).toBe('plain:done');
      expect(log).toEqual([]);
    });
  });

  describe('code registered after the engine was created', () => {
    const START_AT = 1_000;
    const DUE = START_AT + 5_000;

    it('refuses a due delayed start while the new definition is still queued for the catalog', async () => {
      const storage = new MemoryStorage();
      const revision = await deriveWorkflowDefinitionRevision(definitionFor('a', []));
      await routeBuild(storage, revision);
      {
        await using original = await Engine.create({
          storage,
          getNow: () => START_AT,
          workflows: { [TYPE]: definitionFor('a', [], { wait: 'none' }) },
          recover: false,
        });
        await original.start(TYPE, null, { id: 'late-delayed', startAt: DUE });
      }
      const log: BodyLog = [];
      await using engine = await Engine.create({
        storage,
        getNow: () => DUE,
        recover: false,
      });
      engine.register(definitionFor('b', log, { wait: 'none' }));
      // The install is queued, so the revision cache holds nothing for the type yet.
      expect(getInternals(engine).registeredCatalogRevisions.has(TYPE)).toBe(false);
      const before = await storage.get(KEYS.workflow('late-delayed'));

      await engine.scheduler.tick(DUE);

      expect(log).toEqual([]);
      expect(await statusOf(storage, 'late-delayed')).toBe('pending');
      expect(await storage.get(KEYS.workflow('late-delayed'))).toEqual(before);
    });

    it('refuses a stored run on the guard that resume, retry and fork share, instead of passing an unpopulated revision', async () => {
      const storage = new MemoryStorage();
      await seedPinnedRun(storage, 'late-guard', 'signal');
      await using engine = await Engine.create({
        storage,
        recover: false,
      });
      engine.register(definitionFor('b', [], { wait: 'signal' }));
      const internals = getInternals(engine);
      expect(internals.registeredCatalogRevisions.has(TYPE)).toBe(false);
      const state = await readState(storage, 'late-guard');

      const refusal = await refusalOf(
        assertResumedRunMatchesWorkerBinding(internals, state, undefined),
      );

      expect(refusal.registeredRevision).toBe(await registeredRevisionOf(engine));
      expect(refusal.boundRevision).toBe(
        await deriveWorkflowDefinitionRevision(definitionFor('a', [])),
      );
    });
  });

  describe('a pinned workflow registered through registerSource()', () => {
    const SOURCE_TYPE = 'pinned-source';
    const START_AT = 1_000;
    const DUE = START_AT + 5_000;

    function sourceDefinition(variant: Variant) {
      return workflow({
        name: SOURCE_TYPE,
        version: '1.0.0',
        ...(variant === 'b' && { description: 'redeployed' }),
        workerVersioningPolicy: { mode: 'pinned' as const },
      }).execute(async function* (ctx: WorkflowContext) {
        const value = yield* ctx.waitForSignal<string>('go');
        return `source:${value}`;
      });
    }

    /** Registers and resolves the source's `variant` revision, which the pinned run executes. */
    async function registerRevision(engine: Engine, variant: Variant): Promise<string> {
      const definition = sourceDefinition(variant);
      const revision = await deriveWorkflowDefinitionRevision(definition);
      engine.registerSource(
        workflowSource(
          { name: SOURCE_TYPE, location: `./${revision}.ts`, exportName: 'w', revision },
          async () => ({ w: definition }),
        ),
      );
      await engine.resolveWorkflowSource(SOURCE_TYPE, revision);
      return revision;
    }

    /** Starts pinned run `id` on revision A of the source; a `startAt` leaves it pending. */
    async function seedSourceRun(
      storage: MemoryStorage,
      id: string,
      startAt?: number,
    ): Promise<string> {
      await using original = await Engine.create({
        storage,
        getNow: () => START_AT,
        recover: false,
      });
      const revision = await registerRevision(original, 'a');
      await routeBuild(storage, revision, SOURCE_TYPE);
      const active = await original.workflows.getActive(SOURCE_TYPE);
      await original.workflows.activate(SOURCE_TYPE, revision, {
        ...(active !== null && { expectedGeneration: active.generation }),
        policy: { requireExactRevision: false },
      });
      await original.start(SOURCE_TYPE, null, { id, ...(startAt !== undefined && { startAt }) });
      if (startAt === undefined) {
        await waitUntil(async () => (await storage.get(KEYS.checkpoint(id))) !== null);
      }
      return revision;
    }

    /** Points the stored run's binding at another build revision than the source it executes. */
    async function bindToOtherRevision(storage: MemoryStorage, id: string): Promise<void> {
      const state = await readState(storage, id);
      const binding = state.workerBinding;
      if (binding === undefined) throw new Error(`Expected a binding for ${id}`);
      const diverged = {
        ...state,
        workerBinding: {
          ...binding,
          current: { ...binding.current, workflowRevision: 'another-revision' },
        },
      };
      await storage.put(KEYS.workflow(id), encode(diverged));
    }

    async function sourceEngine(storage: MemoryStorage): Promise<Engine> {
      const engine = await Engine.create({ storage, getNow: () => DUE, recover: false });
      await registerRevision(engine, 'a');
      return engine;
    }

    it('starts a due delayed start whose revision matches its build', async () => {
      const storage = new MemoryStorage();
      await seedSourceRun(storage, 'source-delayed', DUE);
      await using engine = await sourceEngine(storage);

      await engine.scheduler.tick(DUE);
      await engine.signal('source-delayed', 'go', 'x');

      expect(await engine.getHandle('source-delayed').result()).toBe('source:x');
    });

    it('forks, previews a fork of, and recovers a run whose revision matches its build', async () => {
      const storage = new MemoryStorage();
      await seedSourceRun(storage, 'source-running');
      await using engine = await sourceEngine(storage);

      const preview = await engine.previewFork('source-running');
      const fork = await engine.fork('source-running');
      const handles = await engine.recoverAll();
      await engine.signal('source-running', 'go', 'y');

      expect(preview).toBeDefined();
      expect(fork.id).not.toBe('source-running');
      expect(handles.map((handle) => handle.id)).toContain('source-running');
      expect(await engine.getHandle('source-running').result()).toBe('source:y');
    });

    it('refuses a delayed start and a resume whose build declares another revision than the source it loads', async () => {
      const storage = new MemoryStorage();
      await seedSourceRun(storage, 'source-diverged-running');
      await seedSourceRun(storage, 'source-diverged-delayed', DUE);
      await bindToOtherRevision(storage, 'source-diverged-running');
      await bindToOtherRevision(storage, 'source-diverged-delayed');
      await using engine = await sourceEngine(storage);

      await engine.scheduler.tick(DUE);
      const refusal = await refusalOf(engine.resume('source-diverged-running'));
      expect(refusal.boundRevision).toBe('another-revision');

      expect(await statusOf(storage, 'source-diverged-delayed')).toBe('pending');
      expect(await statusOf(storage, 'source-diverged-running')).toBe('running');
    });
  });

  describe('fork', () => {
    it('forks a pinned run whose registered revision matches its build', async () => {
      const storage = new MemoryStorage();
      await seedPinnedRun(storage, 'fork-matches', 'signal');
      const log: BodyLog = [];
      await using engine = await redeployedEngine(storage, 'a', log);

      const fork = await engine.fork('fork-matches');

      expect(fork.id).not.toBe('fork-matches');
    });

    it('refuses a default fork, and its preview, on a divergent engine before anything is written', async () => {
      const storage = new MemoryStorage();
      await seedPinnedRun(storage, 'fork-diverges', 'signal');
      const log: BodyLog = [];
      await using engine = await redeployedEngine(storage, 'b', log);
      const before = await snapshot(storage);

      await refusalOf(engine.fork('fork-diverges'));
      await refusalOf(engine.previewFork('fork-diverges'));

      expect(log).toEqual([]);
      expect(await snapshot(storage)).toEqual(before);
    });
  });

  describe('no pin, and execution modes that do not run the body here', () => {
    it('leaves a run with no workerVersioningPolicy unchanged after a redeploy', async () => {
      const storage = new MemoryStorage();
      {
        await using original = await Engine.create({
          storage,
          workflows: { [TYPE]: definitionFor('a', [], { pinned: false }) },
          recover: false,
        });
        await original.start(TYPE, null, { id: 'unpinned' });
        await waitUntil(async () => (await storage.get(KEYS.checkpoint('unpinned'))) !== null);
      }
      const log: BodyLog = [];
      await using engine = await redeployedEngine(storage, 'b', log, { pinned: false });

      const handles = await engine.recoverAll();
      await handles[0]!.signal('go', 'x');

      expect(await handles[0]!.result()).toBe('done:x');
      expect(ranOn(log)).toEqual(['b']);
    });

    it('recovers and continues a pinned run under workflowExecutionMode: "worker" on a redeployed host, where the worker runs the body', async () => {
      const { bunWorkerFactory } = await import('@lostgradient/weft/bun');
      const type = 'three-waits';
      const noop = activity({ name: 'noop', execute: async (input: string) => input });
      const hostDefinition = (variant: Variant) =>
        workflow({
          name: type,
          version: '1.0.0',
          ...(variant === 'b' && { description: 'redeployed' }),
          workerVersioningPolicy: { mode: 'pinned' as const },
        })
          .activities({ noop })
          .execute(async function* () {
            return undefined;
          });
      const workerEngine = (storage: MemoryStorage, variant: Variant) => {
        const logs = createWorkflowLogStore(storage);
        const engine = new Engine({
          storage,
          onLog: logs.sink,
          workflowLogs: logs,
          workflowExecutionMode: 'worker',
          workerExecution: {
            workerUrl: new URL('../../workers/test-fork-log-worker.ts', import.meta.url),
            createWorker: bunWorkerFactory,
            poolSize: 1,
            workflowTurnTimeoutMs: 30_000,
          },
        });
        engine.register(hostDefinition(variant));
        return engine;
      };
      const checkpointStep = async (storage: MemoryStorage) => {
        const bytes = await storage.get(KEYS.checkpoint('worker-mode'));
        return bytes === null ? -1 : deserializeCheckpoint(bytes).step;
      };

      const storage = new MemoryStorage();
      const revision = await deriveWorkflowDefinitionRevision(hostDefinition('a'));
      await routeBuild(storage, revision, type);
      let parkedStep = -1;
      {
        await using first = workerEngine(storage, 'a');
        await ensureWorkflowCatalogReady(first);
        await first.start(type, null, { id: 'worker-mode' });
        await first[ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING]('worker-mode');
        parkedStep = await checkpointStep(storage);
      }

      await using engine = workerEngine(storage, 'b');
      await ensureWorkflowCatalogReady(engine);
      expect(getInternals(engine).inlineStrategy).toBeNull();
      expect(await deriveWorkflowDefinitionRevision(hostDefinition('b'))).not.toBe(revision);
      const skipped = recoverySkippedBy(engine);

      const handles = await engine.recoverAll();
      expect(handles.map((handle) => handle.id)).toEqual(['worker-mode']);
      await engine[ENGINE_WAIT_FOR_SIGNAL_WAITER_FOR_TESTING]('worker-mode');
      await handles[0]!.signal('go', 'x');
      await waitUntil(async () => (await checkpointStep(storage)) > parkedStep);

      expect(skipped).toEqual([]);
      expect(await statusOf(storage, 'worker-mode')).toBe('running');
      const state = await readState(storage, 'worker-mode');
      expect(state.workerBinding?.current.workflowRevision).toBe(revision);
    });
  });
});
