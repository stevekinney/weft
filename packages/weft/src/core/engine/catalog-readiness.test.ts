import { describe, expect, it } from 'bun:test';

import { MemoryStorage } from '../../embedded/storage/src/index.ts';
import {
  rejectionOf,
  throwingRejectionOf,
} from '../../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { KEYS } from '../../storage/keys.ts';
import { removeCatalogEntry } from '../catalog/removal.ts';
import { WorkflowCatalog } from '../catalog/workflow-catalog.ts';
import { encode } from '../codec.ts';
import { buildWorkflowContract } from '../contract/build.ts';
import { buildWorkflowRevisionManifest } from '../contract/manifest.ts';
import { WorkflowRevisionInstalledEvent } from '../events/catalog-events.ts';
import { CleanupWarningEvent } from '../events/system-events.ts';
import { RegistryManifestLimitError } from '../registry-workflow-manifest.ts';
import { workflow, type WorkflowContext } from '../types.ts';
import type { RegisteredWorkflowDefinition } from '../types/workflow-registry.ts';
import { DEFAULT_WORKFLOW_VERSION } from '../versioning.ts';
import { ensureWorkflowCatalogReady, isWorkflowCatalogReady } from './catalog-readiness.ts';
import { EngineDisposedError } from './errors.ts';
import { Engine } from './index.ts';
import { getInternals, getWorkflowCatalog } from './internals.ts';

function noopWorkflow(name: string, version = '1.0.0') {
  return workflow({ name, version }).execute(async function* (_ctx: WorkflowContext) {
    return 'done';
  });
}

describe('ensureWorkflowCatalogReady', () => {
  it('memoizes so two concurrent callers await one drain', async () => {
    await using storage = new MemoryStorage();
    const originalScan = storage.scan.bind(storage);
    let scanCalls = 0;
    storage.scan = (prefix, options) => {
      scanCalls += 1;
      return originalScan(prefix, options);
    };
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    engine.register(noopWorkflow('alpha'));

    await Promise.all([ensureWorkflowCatalogReady(engine), ensureWorkflowCatalogReady(engine)]);

    // Restoring scans `catalog-tombstone:` (the WFT-17/18 orphan sweep),
    // `catalog-entry:`, and `catalog-active:` once each — three scans
    // total, not six, proving the concurrent callers shared one drain
    // rather than each restoring independently.
    expect(scanCalls).toBe(3);
    expect(getWorkflowCatalog(engine).resolveActive('alpha')?.generation).toBe(1);
  });

  it('re-arms and drains a workflow registered after the first drain completed', async () => {
    await using storage = new MemoryStorage();
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    engine.register(noopWorkflow('alpha'));
    await ensureWorkflowCatalogReady(engine);
    expect(getWorkflowCatalog(engine).resolveActive('beta')).toBeUndefined();

    engine.register(noopWorkflow('beta'));
    await ensureWorkflowCatalogReady(engine);

    expect(getWorkflowCatalog(engine).resolveActive('beta')?.generation).toBe(1);
  });

  it('does not re-scan storage on a re-arm: only the newly pending name is processed', async () => {
    await using storage = new MemoryStorage();
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    engine.register(noopWorkflow('alpha'));
    await ensureWorkflowCatalogReady(engine);

    const originalScan = storage.scan.bind(storage);
    let scanCalls = 0;
    storage.scan = (prefix, options) => {
      scanCalls += 1;
      return originalScan(prefix, options);
    };
    engine.register(noopWorkflow('beta'));
    await ensureWorkflowCatalogReady(engine);

    expect(scanCalls).toBe(0);
  });

  it('surfaces RegistryManifestLimitError from an oversized contract at the awaiting call site', async () => {
    await using storage = new MemoryStorage();
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    // `workflowVersion` over MAX_CONTRACT_IDENTIFIER_BYTES (512 bytes).
    engine.register(noopWorkflow('oversized', 'v'.repeat(600)));

    expect(await throwingRejectionOf(ensureWorkflowCatalogReady(engine))).toThrow(
      RegistryManifestLimitError,
    );
  });

  it('the fast path returns synchronously-resolved when nothing is pending and the catalog is restored', async () => {
    await using storage = new MemoryStorage();
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    engine.register(noopWorkflow('alpha'));
    await ensureWorkflowCatalogReady(engine);

    expect(getInternals(engine).catalogRestored).toBe(true);
    expect(getInternals(engine).pendingCatalogInstalls).toHaveLength(0);
    expect(await ensureWorkflowCatalogReady(engine)).toBeUndefined();
  });

  it('reports not-ready while a drain is still installing its snapshot, and a caller arriving mid-drain waits for every name', async () => {
    await using storage = new MemoryStorage();
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    engine.register(noopWorkflow('alpha'));
    engine.register(noopWorkflow('beta'));

    // The drain snapshots and clears the pending queue before installing
    // anything, so this listener runs after `alpha` is recorded but while
    // `beta` is still only in the drain's local snapshot.
    let readyMidDrain: boolean | undefined;
    let midDrainCaller: Promise<boolean> | undefined;
    engine.addEventListener(WorkflowRevisionInstalledEvent.type, (event) => {
      if (event.workflowType !== 'alpha') return;
      readyMidDrain = isWorkflowCatalogReady(engine);
      midDrainCaller = ensureWorkflowCatalogReady(engine).then(() =>
        getInternals(engine).registeredCatalogRevisions.has('beta'),
      );
    });

    await ensureWorkflowCatalogReady(engine);

    expect(readyMidDrain).toBe(false);
    expect(await midDrainCaller).toBe(true);
  });

  it('re-queues the failing name AND every name behind it in the drain order, rather than dropping them, when one manifest build fails mid-drain', async () => {
    await using storage = new MemoryStorage();
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    // `oversized` is registered first so it is drained before `good` — a
    // manifest-build failure on `oversized` must not silently drop `good`,
    // which is still queued behind it, from `pendingCatalogInstalls`.
    engine.register(noopWorkflow('oversized', 'v'.repeat(600)));
    engine.register(noopWorkflow('good'));

    expect(await throwingRejectionOf(ensureWorkflowCatalogReady(engine))).toThrow(
      RegistryManifestLimitError,
    );

    // Neither name was dropped: both are still queued for the next attempt,
    // and `isWorkflowCatalogReady` must not report a false "ready" with
    // `good` silently lost.
    expect(getInternals(engine).pendingCatalogInstalls).toEqual(['oversized', 'good']);
    expect(getWorkflowCatalog(engine).resolveActive('good')).toBeUndefined();

    // Simulate `oversized` being unregistered before the retry (the
    // documented "unregistered between being queued and this drain running"
    // path already handled inside the drain loop) so the next drain can
    // make it past `oversized` and reach `good`.
    getInternals(engine).registrations.delete('oversized');

    await ensureWorkflowCatalogReady(engine);

    expect(getWorkflowCatalog(engine).resolveActive('good')?.generation).toBe(1);
    expect(getInternals(engine).pendingCatalogInstalls).toHaveLength(0);
  });

  it('rejects with EngineDisposedError when the engine was disposed before a pending drain runs', async () => {
    const storage = new MemoryStorage();
    const engine = new Engine({ storage, backgroundTasks: 'manual' });
    engine.register(noopWorkflow('alpha'));
    engine[Symbol.dispose]();

    expect(await rejectionOf(ensureWorkflowCatalogReady(engine))).toBeInstanceOf(
      EngineDisposedError,
    );
    storage[Symbol.dispose]();
  });

  it('a restart (fresh Engine instance registering against the same storage) reverts a prior manual activate() — activateRegistered is documented-intended unconditional, not a regression (WFT-11)', async () => {
    await using storage = new MemoryStorage();
    const firstProcessEngine = new Engine({ storage, backgroundTasks: 'manual' });
    firstProcessEngine.register(noopWorkflow('alpha'));
    await ensureWorkflowCatalogReady(firstProcessEngine);
    const catalog = getWorkflowCatalog(firstProcessEngine);
    const registeredPointer = catalog.resolveActive('alpha');
    expect(registeredPointer).toBeDefined();

    // A manual `engine.workflows.activate()`-style candidate activation
    // (exercised directly against the catalog here, same as
    // `engine-workflows-namespace.test.ts` exercises through the public
    // surface): a docs-only variant, same contractHash, different revision.
    const registeredRecord = await catalog.resolveEntry('alpha', registeredPointer!.revision);
    const manualCandidate = await catalog.install({
      manifestVersion: 1,
      name: 'alpha',
      workflowVersion: '1.0.0',
      revision: 'manually-activated-revision',
      contractHash: registeredRecord!.manifest.contractHash,
      contract: registeredRecord!.manifest.contract,
    });
    const manualResult = await catalog.activateCandidate('alpha', manualCandidate.manifest, {
      expectedGeneration: registeredPointer!.generation,
      policy: { requireExactRevision: false },
    });
    expect(manualResult.applied).toBe(true);
    expect(catalog.resolveActive('alpha')?.revision).toBe('manually-activated-revision');
    firstProcessEngine[Symbol.dispose]();

    // Simulate a restart: a FRESH `Engine` instance, sharing the same
    // durable storage, registering the same workflow. Its own
    // `workflowDefinitionsByName` starts empty, so `register()` is not the
    // idempotent no-op path — it commits and queues a fresh catalog
    // install, which drains through `activateRegistered`'s unconditional
    // path and reverts the manual activation back to the registered
    // definition's own revision. Documented intended behavior (see
    // `engine-workflows-namespace.ts`'s module doc), not a bug.
    const restartedEngine = new Engine({ storage, backgroundTasks: 'manual' });
    restartedEngine.register(noopWorkflow('alpha'));
    await ensureWorkflowCatalogReady(restartedEngine);

    expect(getWorkflowCatalog(restartedEngine).resolveActive('alpha')?.revision).toBe(
      registeredPointer!.revision,
    );
    restartedEngine[Symbol.dispose]();
  });

  it('records the activated revision in registeredCatalogRevisions and dispatches WorkflowRevisionInstalledEvent (WFT-12)', async () => {
    await using storage = new MemoryStorage();
    await using engine = new Engine({ storage, backgroundTasks: 'manual' });
    const installed: WorkflowRevisionInstalledEvent[] = [];
    engine.addEventListener(WorkflowRevisionInstalledEvent.type, (e) => installed.push(e));
    engine.register(noopWorkflow('alpha'));

    await ensureWorkflowCatalogReady(engine);

    const revision = getWorkflowCatalog(engine).resolveActive('alpha')?.revision;
    expect(revision).toBeDefined();
    expect(getInternals(engine).registeredCatalogRevisions.get('alpha')).toBe(revision);
    expect(installed).toHaveLength(1);
    expect(installed[0]?.workflowType).toBe('alpha');
    expect(installed[0]?.revision).toBe(revision);
  });

  it('does not dispatch WorkflowRevisionInstalledEvent again on a byte-identical re-drain (restart-shaped)', async () => {
    await using storage = new MemoryStorage();
    await using engineA = new Engine({ storage, backgroundTasks: 'manual' });
    engineA.register(noopWorkflow('alpha'));
    await ensureWorkflowCatalogReady(engineA);

    await using engineB = new Engine({ storage, backgroundTasks: 'manual' });
    const installed: WorkflowRevisionInstalledEvent[] = [];
    engineB.addEventListener(WorkflowRevisionInstalledEvent.type, (e) => installed.push(e));
    engineB.register(noopWorkflow('alpha'));

    await ensureWorkflowCatalogReady(engineB);

    expect(installed).toHaveLength(0);
  });
});

function fakeDefinition(type: string): RegisteredWorkflowDefinition {
  return { type, version: '1.0.0', tags: [] };
}

describe('ensureWorkflowCatalogReady — boot-time orphaned-tombstone sweep (WFT-17/18)', () => {
  it('restores an orphaned tombstone (from a simulated crashed removal) still referenced by a non-terminal run BEFORE building its in-memory catalog snapshot', async () => {
    await using storage = new MemoryStorage();
    const catalog = new WorkflowCatalog(storage);
    const contract = buildWorkflowContract({ name: 'checkout', version: '1.0.0' });
    const v1 = await buildWorkflowRevisionManifest(contract);
    const v2 = await buildWorkflowRevisionManifest(
      buildWorkflowContract({
        name: 'checkout',
        version: '1.0.0',
        description: 'a later revision',
      }),
    );
    await catalog.activateRegistered('checkout', v1, fakeDefinition('checkout'));
    await catalog.activateRegistered('checkout', v2, fakeDefinition('checkout'));

    // A non-terminal run pinned to v1 — the durable reference the sweep's
    // fresh reference count must see.
    await storage.put(
      KEYS.workflow('checkout-pinned'),
      encode({
        id: 'checkout-pinned',
        type: 'checkout',
        status: 'running',
        input: null,
        versionTuple: { workflowVersion: DEFAULT_WORKFLOW_VERSION },
        revision: v1.revision,
        createdAt: 1,
        updatedAt: 1,
      }),
    );

    // Simulate the crash: `removeCatalogEntry`'s delete+tombstone commits,
    // but (unlike a real `removeWorkflowRevision()` call) nothing resolves
    // it — the process "crashed" right here.
    const removed = await removeCatalogEntry(storage, 'checkout', v1.revision);
    if (removed.outcome !== 'removed') throw new Error('expected removed');
    expect(await storage.get(KEYS.catalogEntry('checkout', v1.revision))).toBeNull();

    // A fresh engine — simulating the restart after the crash.
    await using recovered = new Engine({ storage, backgroundTasks: 'manual' });
    await ensureWorkflowCatalogReady(recovered);

    expect(await storage.get(KEYS.catalogTombstone('checkout', v1.revision))).toBeNull();
    expect(await getWorkflowCatalog(recovered).hasInstalled('checkout', v1.revision)).toBe(true);
  });

  it('finalizes an orphaned tombstone with no remaining references before building its in-memory catalog snapshot', async () => {
    await using storage = new MemoryStorage();
    const catalog = new WorkflowCatalog(storage);
    const contract = buildWorkflowContract({ name: 'checkout', version: '1.0.0' });
    const v1 = await buildWorkflowRevisionManifest(contract);
    const v2 = await buildWorkflowRevisionManifest(
      buildWorkflowContract({
        name: 'checkout',
        version: '1.0.0',
        description: 'a later revision',
      }),
    );
    await catalog.activateRegistered('checkout', v1, fakeDefinition('checkout'));
    await catalog.activateRegistered('checkout', v2, fakeDefinition('checkout'));

    const removed = await removeCatalogEntry(storage, 'checkout', v1.revision);
    if (removed.outcome !== 'removed') throw new Error('expected removed');

    await using recovered = new Engine({ storage, backgroundTasks: 'manual' });
    await ensureWorkflowCatalogReady(recovered);

    expect(await storage.get(KEYS.catalogTombstone('checkout', v1.revision))).toBeNull();
    expect(await getWorkflowCatalog(recovered).hasInstalled('checkout', v1.revision)).toBe(false);
  });

  it('reports an isolated tombstone-resolution failure as a bounded CleanupWarningEvent and still completes catalog readiness (WFT-21, Codex review, item 8)', async () => {
    await using storage = new MemoryStorage();
    const catalog = new WorkflowCatalog(storage);
    const contract = buildWorkflowContract({ name: 'checkout', version: '1.0.0' });
    const v1 = await buildWorkflowRevisionManifest(contract);
    const v2 = await buildWorkflowRevisionManifest(
      buildWorkflowContract({
        name: 'checkout',
        version: '1.0.0',
        description: 'a later revision',
      }),
    );
    await catalog.activateRegistered('checkout', v1, fakeDefinition('checkout'));
    await catalog.activateRegistered('checkout', v2, fakeDefinition('checkout'));

    const removed = await removeCatalogEntry(storage, 'checkout', v1.revision);
    if (removed.outcome !== 'removed') throw new Error('expected removed');
    // Corrupt the orphaned tombstone's own manifest bytes — before this fix,
    // this single corrupt record would propagate out of the whole sweep and
    // permanently block catalog readiness (and therefore every
    // start/resume/fork/recovery call) on every future call.
    await storage.put(
      KEYS.catalogTombstone('checkout', v1.revision),
      new TextEncoder().encode('not json'),
    );

    await using recovered = new Engine({ storage, backgroundTasks: 'manual' });
    const warnings: CleanupWarningEvent[] = [];
    recovered.addEventListener(CleanupWarningEvent.type, (event) => {
      warnings.push(event);
    });

    expect(await ensureWorkflowCatalogReady(recovered)).toBeUndefined();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.source).toBe(`catalog-tombstone-boot-sweep:checkout:${v1.revision}`);
    expect(warnings[0]?.error).toBeInstanceOf(Error);

    // The corrupt tombstone is left untouched — neither restored nor
    // finalized — and catalog readiness still completes.
    expect(await storage.get(KEYS.catalogTombstone('checkout', v1.revision))).not.toBeNull();
    expect(getInternals(recovered).catalogRestored).toBe(true);
  });
});
