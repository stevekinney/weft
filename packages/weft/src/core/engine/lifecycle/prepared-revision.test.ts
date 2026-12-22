import { describe, expect, it } from 'bun:test';

import { MemoryStorage } from '../../../embedded/storage/src/index.ts';
import { rejectionOf } from '../../../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import {
  DEPLOYMENT,
  buildManifest,
} from '../../../worker/deployment-build-fixture.test-support.ts';
import { WorkerDeploymentCatalog } from '../../../worker/deployment-routing.ts';
import { workflowSource } from '../../source/index.ts';
import { workflow, type WorkflowDefinition } from '../../types.ts';
import { deriveWorkflowDefinitionRevision } from '../definition-revision.ts';
import { Engine } from '../index.ts';
import { getInternals } from '../internals.ts';
import { WorkflowClaimUnavailableError } from '../lease-errors.ts';
import { PinnedWorkflowRevisionDivergedError } from '../revision-errors.ts';

const TYPE = 'prepared-revision';
const OPTIONS = { id: 'reserved-revision', tags: ['weft:reserved-start'] };

function definitionFor(variant: 'original' | 'replacement', calls: string[]): WorkflowDefinition {
  return {
    name: TYPE,
    version: '0.0.0',
    description: variant,
    workerVersioningPolicy: { mode: 'pinned' },
    async *handler() {
      calls.push(variant);
      return variant;
    },
  };
}

async function snapshot(storage: MemoryStorage): Promise<[string, string][]> {
  const entries: [string, string][] = [];
  for await (const [key, value] of storage.scan(''))
    entries.push([key, Buffer.from(value).toString('base64')]);
  return entries.toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

async function routeBuild(storage: MemoryStorage, revision: string): Promise<void> {
  const manifest = buildManifest(revision, 'build-1', TYPE);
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

async function fixture() {
  const storage = new MemoryStorage();
  const calls: string[] = [];
  const original = definitionFor('original', calls);
  const replacement = definitionFor('replacement', calls);
  const revision = await deriveWorkflowDefinitionRevision(original);
  await routeBuild(storage, revision);
  const options = {
    storage,
    ownership: 'workflow-lease' as const,
    backgroundTasks: 'manual' as const,
    recover: false,
  };
  await using creator = await Engine.create({ ...options, workflows: { [TYPE]: original } });
  const prepared = await creator.prepare(TYPE, null, OPTIONS);
  await prepared.release();
  return { storage, calls, original, replacement, revision, options };
}

describe('prepared workflow pinned revisions', () => {
  it.each(['inline', 'realm'] as const)(
    'does not resolve an unguarded %s dynamic source before a refused claim',
    async (mode) => {
      const storage = new MemoryStorage();
      const definition = workflow({
        name: TYPE,
        ...(mode === 'realm' && { workerVersioningPolicy: { mode: 'pinned' as const } }),
      }).execute(async function* () {
        return 'original';
      });
      const options = {
        storage,
        ownership: 'workflow-lease' as const,
        backgroundTasks: 'manual' as const,
        recover: false,
      };
      const revision = await deriveWorkflowDefinitionRevision(definition);
      if (mode === 'realm') await routeBuild(storage, revision);
      await using creator = await Engine.create({ ...options, workflows: { [TYPE]: definition } });
      await creator.prepare(TYPE, null, OPTIONS);
      await using successor = await Engine.create({
        ...options,
        ...(mode === 'realm' && {
          workflowExecutionMode: 'realm' as const,
          revisionRealmExecution: { resolveRevisionRealmConfig: () => undefined },
        }),
      });
      let loads = 0;
      successor.registerSource(
        workflowSource(
          { name: TYPE, location: './prepared.ts', exportName: 'definition', revision },
          async () => {
            loads++;
            return { definition };
          },
        ),
      );
      expect(await rejectionOf(successor.adoptPrepared(TYPE, null, OPTIONS))).toBeInstanceOf(
        WorkflowClaimUnavailableError,
      );
      expect(loads).toBe(0);
      expect(await creator.get(OPTIONS.id)).toMatchObject({ status: 'pending' });
    },
  );

  it('refuses divergent adoption without mutation and lets the matching successor retry', async () => {
    const { storage, calls, original, replacement, revision, options } = await fixture();
    await using successor = await Engine.create({ ...options, workflows: { [TYPE]: replacement } });
    const before = await snapshot(storage);
    const failure = await rejectionOf(successor.adoptPrepared(TYPE, null, OPTIONS));
    expect(failure).toBeInstanceOf(PinnedWorkflowRevisionDivergedError);
    if (!(failure instanceof PinnedWorkflowRevisionDivergedError)) throw failure;
    expect(failure.boundRevision).toBe(revision);
    expect(calls).toEqual([]);
    expect(await snapshot(storage)).toEqual(before);
    expect(getInternals(successor).pendingStarts.has(OPTIONS.id)).toBe(false);
    expect(getInternals(successor).workflowHeaders.has(OPTIONS.id)).toBe(false);

    successor.register(original);
    await successor.workflows.listRevisions(TYPE);
    const adopted = await successor.adoptPrepared(TYPE, null, OPTIONS);
    expect(await successor.get(OPTIONS.id)).toMatchObject({ status: 'pending' });
    const launched = await adopted.launch();
    expect(await launched.result()).toBe('original');
    expect(calls).toEqual(['original']);
  });

  it('rechecks replacement after adoption before launch writes and permits matching retry', async () => {
    const { storage, calls, original, replacement, options } = await fixture();
    await using successor = await Engine.create({ ...options, workflows: { [TYPE]: original } });
    const adopted = await successor.adoptPrepared(TYPE, null, OPTIONS);
    // Plain structural definitions support replacement through the public register API.
    successor.register(replacement);
    await successor.workflows.listRevisions(TYPE);
    const before = await snapshot(storage);
    expect(await rejectionOf(adopted.launch())).toBeInstanceOf(PinnedWorkflowRevisionDivergedError);
    expect(calls).toEqual([]);
    expect(await snapshot(storage)).toEqual(before);
    expect(await successor.get(OPTIONS.id)).toMatchObject({ status: 'pending' });

    successor.register(original);
    await successor.workflows.listRevisions(TYPE);
    const retried = await successor.adoptPrepared(TYPE, null, OPTIONS);
    const launched = await retried.launch();
    expect(await launched.result()).toBe('original');
    expect(calls).toEqual(['original']);
  });
});
