import { ExtData, decode as msgpackDecode, encode as msgpackEncode } from '@msgpack/msgpack';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MemoryStorage } from '../../embedded/storage/src/index.ts';
import { BunSQLiteStorage } from '../../embedded/storage-bun-sqlite/src/index.ts';
import { waitForCondition } from '../../../test-support/embedded/testing/src/fake-timers.ts';
import {
  rejectionOf,
  throwingRejectionOf,
} from '../../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { KEYS } from '../../storage/keys.ts';
import { decode, encode } from '../codec.ts';
import {
  SerializerNotRegisteredError,
  registerSerializer,
  resetSerializerRegistryForTesting,
} from '../codec/serializer-registry.ts';
import { verifyEventLog } from '../event-log-verify.ts';
import {
  CURRENT_PERSISTED_DATA_SCHEMA_VERSION,
  PERSISTED_DATA_SCHEMA_VERSION_KEY,
  PersistedDataCorruptError,
  PersistedDataIncompatibleError,
} from '../persisted-data-incompatible-error.ts';
import { workflow, type WorkflowContext } from '../types.ts';
import {
  CURRENT_CHECKPOINT_SCHEMA_VERSION,
  CheckpointSchemaVersionError,
} from '../types/checkpoint.ts';
import { Engine } from './index.ts';

const REGEXP_EXTENSION_TYPE = 2;

function encodeCheckpointWithInvalidRegExp(workflowId: string): Uint8Array {
  return msgpackEncode({
    workflowId,
    step: 1,
    locals: {
      pattern: new ExtData(REGEXP_EXTENSION_TYPE, msgpackEncode({ source: 'hello', flags: 'z' })),
    },
    accumulatedResults: [],
    searchAttributes: {},
    version: '1.0.0',
    schemaVersion: CURRENT_CHECKPOINT_SCHEMA_VERSION,
    createdAt: 1_778_716_800_000,
  });
}

async function waitForCheckpoint(
  storage: Pick<MemoryStorage, 'get'>,
  workflowId: string,
): Promise<void> {
  await waitForCondition(async () => (await storage.get(KEYS.checkpoint(workflowId))) !== null, {
    label: `checkpoint for ${workflowId}`,
  });
}

describe('checkpoint decode failures during recovery', () => {
  it('fails only the workflow whose checkpoint contains an invalid RegExp extension', async () => {
    const storage = new MemoryStorage();
    const waitingWorkflow = workflow({ name: 'checkpoint-decode-waiter' }).execute(async function* (
      ctx: WorkflowContext,
    ) {
      yield* ctx.waitForSignal('continue');
      return 'resumed';
    });

    {
      await using original = new Engine({ storage });
      original.register(waitingWorkflow);
      await original.start('checkpoint-decode-waiter', null, { id: 'corrupt-checkpoint' });
      await original.start('checkpoint-decode-waiter', null, { id: 'healthy-checkpoint' });
      await waitForCheckpoint(storage, 'corrupt-checkpoint');
      await waitForCheckpoint(storage, 'healthy-checkpoint');
    }

    await storage.put(
      KEYS.checkpoint('corrupt-checkpoint'),
      encodeCheckpointWithInvalidRegExp('corrupt-checkpoint'),
    );

    await using recovered = new Engine({ storage });
    recovered.register(waitingWorkflow);

    const handles = await recovered.recoverAll();

    expect(handles.map((handle) => handle.id)).toEqual(['healthy-checkpoint']);
    const corruptSummary = await recovered.get('corrupt-checkpoint');
    expect(corruptSummary?.status).toBe('failed');
    expect(corruptSummary?.error).toContain('RegExp extension type 2');

    const healthyHandle = handles[0]!;
    await healthyHandle.signal('continue');
    expect(await healthyHandle.result()).toBe('resumed');
  });
});

// ---------------------------------------------------------------------------
// Corrupt persisted state on a real database file (COR-3052). Each case writes the damage the
// way a damaged disk or a bad restore would: straight into the row, under an engine that is
// not running, then boots a second engine on the same file.
// ---------------------------------------------------------------------------

const databaseDirectories: string[] = [];

afterEach(() => {
  for (const directory of databaseDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

const CORRUPT_ID = 'a-corrupt';
const HEALTHY_ID = 'b-healthy';

const parkedWorkflow = workflow({ name: 'corruption-waiter' }).execute(async function* (
  ctx: WorkflowContext,
) {
  yield* ctx.waitForSignal('first');
  yield* ctx.waitForSignal('continue');
  return 'resumed';
});

/**
 * Two runs in one on-disk database, each past its first signal and parked on the second, so each
 * holds a checkpoint history entry and an event row. The corrupt run's id sorts first, so a
 * recovery sweep that aborts on it never reaches the healthy run.
 */
async function parkTwoWorkflowsOnDisk(): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), 'weft-corruption-'));
  databaseDirectories.push(directory);
  const databasePath = join(directory, 'weft.db');
  using storage = new BunSQLiteStorage(databasePath);
  await using original = new Engine({ storage });
  original.register(parkedWorkflow);
  for (const id of [CORRUPT_ID, HEALTHY_ID]) {
    const handle = await original.start('corruption-waiter', null, { id });
    await handle.signal('first');
    await waitForCondition(async () => (await storage.get(KEYS.event(id, 0))) !== null, {
      label: `first event of ${id}`,
    });
  }
  return databasePath;
}

async function rewriteRow(
  databasePath: string,
  key: string,
  rewrite: (bytes: Uint8Array) => Uint8Array,
): Promise<Uint8Array> {
  using storage = new BunSQLiteStorage(databasePath);
  const original = await storage.get(key);
  if (original === null) throw new Error(`Expected a stored row at ${key}`);
  await storage.put(key, rewrite(original));
  return original;
}

describe('undecodable checkpoint rows on a database file', () => {
  const undecodableRows: Record<string, (bytes: Uint8Array) => Uint8Array> = {
    truncated: (bytes) => bytes.slice(0, Math.floor(bytes.byteLength / 2)),
    garbage: () => new Uint8Array([0xc1, 0xff, 0x00, 0x13, 0x37]),
    empty: () => new Uint8Array(),
  };

  for (const [label, damage] of Object.entries(undecodableRows)) {
    it(`fails only the run whose checkpoint row is ${label} and recovers the healthy run`, async () => {
      const databasePath = await parkTwoWorkflowsOnDisk();
      await rewriteRow(databasePath, KEYS.checkpoint(CORRUPT_ID), damage);

      using storage = new BunSQLiteStorage(databasePath);
      await using recovered = new Engine({ storage });
      recovered.register(parkedWorkflow);

      const handles = await recovered.recoverAll();

      expect(handles.map((handle) => handle.id)).toEqual([HEALTHY_ID]);
      const corruptSummary = await recovered.get(CORRUPT_ID);
      expect(corruptSummary?.status).toBe('failed');
      expect(corruptSummary?.error).toBe(
        new PersistedDataCorruptError(KEYS.checkpoint(CORRUPT_ID)).message,
      );
      await handles[0]!.signal('continue');
      expect(await handles[0]!.result()).toBe('resumed');
    });
  }
});

describe('repairing a run whose checkpoint row is corrupt', () => {
  it('does not revive a failed run when its row is restored in place', async () => {
    const databasePath = await parkTwoWorkflowsOnDisk();
    const intact = await rewriteRow(
      databasePath,
      KEYS.checkpoint(CORRUPT_ID),
      () => new Uint8Array([0xc1]),
    );
    {
      using storage = new BunSQLiteStorage(databasePath);
      await using failing = new Engine({ storage });
      failing.register(parkedWorkflow);
      await failing.recoverAll();
    }
    await rewriteRow(databasePath, KEYS.checkpoint(CORRUPT_ID), () => intact);

    using storage = new BunSQLiteStorage(databasePath);
    await using restored = new Engine({ storage });
    restored.register(parkedWorkflow);
    const handles = await restored.recoverAll();

    expect(handles.map((handle) => handle.id)).toEqual([HEALTHY_ID]);
    const run = await restored.get(CORRUPT_ID);
    expect(run?.status).toBe('failed');
    expect(await throwingRejectionOf(restored.resume(CORRUPT_ID))).toThrow(/status is "failed"/);
  });

  it('forks a new run from the last intact checkpoint history entry', async () => {
    const databasePath = await parkTwoWorkflowsOnDisk();
    await rewriteRow(databasePath, KEYS.checkpoint(CORRUPT_ID), () => new Uint8Array([0xc1]));

    using storage = new BunSQLiteStorage(databasePath);
    await using recovered = new Engine({ storage });
    recovered.register(parkedWorkflow);
    await recovered.recoverAll();
    const failedRun = await recovered.get(CORRUPT_ID);
    expect(failedRun?.status).toBe('failed');

    const [latestIntact] = await recovered.listCheckpoints(CORRUPT_ID);
    const forked = await recovered.fork(CORRUPT_ID, { fromStep: latestIntact!.step });
    await forked.signal('continue');

    expect(await forked.result()).toBe('resumed');
  });
});

describe('persisted-data schema version on a database file', () => {
  it('refuses to open a file stamped with another persisted-data schema version', async () => {
    const databasePath = await parkTwoWorkflowsOnDisk();
    using storage = new BunSQLiteStorage(databasePath);
    await storage.put(
      PERSISTED_DATA_SCHEMA_VERSION_KEY,
      new TextEncoder().encode(String(CURRENT_PERSISTED_DATA_SCHEMA_VERSION + 1)),
    );

    const error = await rejectionOf(Engine.create({ storage, recover: false }));

    expect(error).toBeInstanceOf(PersistedDataIncompatibleError);
    expect((error as PersistedDataIncompatibleError).foundVersion).toBe(
      CURRENT_PERSISTED_DATA_SCHEMA_VERSION + 1,
    );
    expect((error as PersistedDataIncompatibleError).expectedVersion).toBe(
      CURRENT_PERSISTED_DATA_SCHEMA_VERSION,
    );
  });
});

describe('unknown checkpoint schema version on a database file', () => {
  it('stops recovery with CheckpointSchemaVersionError, leaves the run untouched, and recovers once the row is restored', async () => {
    const databasePath = await parkTwoWorkflowsOnDisk();
    const intact = await rewriteRow(databasePath, KEYS.checkpoint(CORRUPT_ID), (bytes) => {
      const decoded = msgpackDecode(bytes) as Record<string, unknown>;
      return msgpackEncode({ ...decoded, schemaVersion: CURRENT_CHECKPOINT_SCHEMA_VERSION + 1 });
    });

    {
      using storage = new BunSQLiteStorage(databasePath);
      await using refused = new Engine({ storage });
      refused.register(parkedWorkflow);

      const error = await rejectionOf(refused.recoverAll());

      expect(error).toBeInstanceOf(CheckpointSchemaVersionError);
      expect((error as CheckpointSchemaVersionError).found).toBe(
        CURRENT_CHECKPOINT_SCHEMA_VERSION + 1,
      );
      // A newer engine wrote it: failing the run would destroy work an upgraded host can read.
      const untouched = await refused.get(CORRUPT_ID);
      expect(untouched?.status).toBe('running');
    }

    await rewriteRow(databasePath, KEYS.checkpoint(CORRUPT_ID), () => intact);
    using storage = new BunSQLiteStorage(databasePath);
    await using restored = new Engine({ storage });
    restored.register(parkedWorkflow);

    const handles = await restored.recoverAll();

    expect(handles.map((handle) => handle.id)).toEqual([CORRUPT_ID, HEALTHY_ID]);
    for (const handle of handles) await handle.signal('continue');
    expect(await Promise.all(handles.map((handle) => handle.result()))).toEqual([
      'resumed',
      'resumed',
    ]);
  });
});

describe('a custom serializer the restarted host has not registered', () => {
  class Money {
    constructor(readonly cents: number) {}
  }
  const registerMoney = () =>
    registerSerializer(
      Money,
      {
        toJSON: (money) => ({ cents: money.cents }),
        fromJSON: (data) => new Money((data as { cents: number }).cents),
      },
      { tag: 'recovery-money' },
    );
  const moneyWorkflow = workflow({ name: 'money-waiter' }).execute(async function* (
    ctx: WorkflowContext,
  ) {
    const paid = yield* ctx.waitForSignal<Money>('paid');
    yield* ctx.waitForSignal('continue');
    return paid.cents;
  });

  afterEach(() => {
    resetSerializerRegistryForTesting();
  });

  it('rejects recovery without failing the run, which recovers once the serializer is registered', async () => {
    registerMoney();
    const directory = mkdtempSync(join(tmpdir(), 'weft-serializer-'));
    databaseDirectories.push(directory);
    const databasePath = join(directory, 'weft.db');
    {
      using storage = new BunSQLiteStorage(databasePath);
      await using original = new Engine({ storage });
      original.register(moneyWorkflow);
      const handle = await original.start('money-waiter', null, { id: 'money-run' });
      await handle.signal('paid', new Money(250));
      await waitForCondition(async () => (await storage.get(KEYS.event('money-run', 0))) !== null, {
        label: 'the paid event',
      });
    }

    resetSerializerRegistryForTesting();
    {
      using storage = new BunSQLiteStorage(databasePath);
      await using unconfigured = new Engine({ storage });
      unconfigured.register(moneyWorkflow);

      const error = await rejectionOf(unconfigured.recoverAll());

      expect(error).toBeInstanceOf(SerializerNotRegisteredError);
      expect(error).not.toBeInstanceOf(PersistedDataCorruptError);
      // The bytes are intact, so failing the run would destroy work a corrected host can read.
      const untouched = await unconfigured.get('money-run');
      expect(untouched?.status).toBe('running');
    }

    registerMoney();
    using storage = new BunSQLiteStorage(databasePath);
    await using configured = new Engine({ storage });
    configured.register(moneyWorkflow);

    const handles = await configured.recoverAll();

    expect(handles.map((handle) => handle.id)).toEqual(['money-run']);
    await handles[0]!.signal('continue');
    expect(await handles[0]!.result()).toBe(250);
  });
});

describe('tampered event rows on a database file', () => {
  const twoSignalWorkflow = workflow({ name: 'tamper-two-signals' }).execute(async function* (
    ctx: WorkflowContext,
  ) {
    yield* ctx.waitForSignal('first');
    yield* ctx.waitForSignal('second');
    return 'done';
  });

  async function runTwoSignalWorkflow(): Promise<string> {
    const directory = mkdtempSync(join(tmpdir(), 'weft-tamper-'));
    databaseDirectories.push(directory);
    const databasePath = join(directory, 'weft.db');
    using storage = new BunSQLiteStorage(databasePath);
    await using engine = new Engine({ storage });
    engine.register(twoSignalWorkflow);
    const handle = await engine.start('tamper-two-signals', null, { id: 'tampered' });
    await handle.signal('first');
    await handle.signal('second');
    expect(await handle.result()).toBe('done');
    expect(await verifyEventLog(storage, 'tampered')).toEqual({ valid: true });
    return databasePath;
  }

  it('reports the first sequence whose chain link no longer matches a rewritten row', async () => {
    const databasePath = await runTwoSignalWorkflow();
    await rewriteRow(databasePath, KEYS.event('tampered', 0), (bytes) => {
      const entry = decode(bytes) as Record<string, unknown>;
      return encode({ ...entry, payload: 'TAMPERED' });
    });

    using storage = new BunSQLiteStorage(databasePath);
    // Row 0 still starts the chain; row 1 holds the hash of row 0 as it was written.
    expect(await verifyEventLog(storage, 'tampered')).toEqual({
      valid: false,
      firstInvalidSequence: 1,
    });
  });

  it('reports the sequence of a row that no longer decodes', async () => {
    const databasePath = await runTwoSignalWorkflow();
    await rewriteRow(databasePath, KEYS.event('tampered', 1), () => new Uint8Array([0xc1, 0xff]));

    using storage = new BunSQLiteStorage(databasePath);
    expect(await verifyEventLog(storage, 'tampered')).toEqual({
      valid: false,
      firstInvalidSequence: 1,
    });
  });

  it('fails only the run whose event row no longer decodes and recovers the healthy run', async () => {
    const databasePath = await parkTwoWorkflowsOnDisk();
    await rewriteRow(databasePath, KEYS.event(CORRUPT_ID, 0), () => new Uint8Array([0xc1, 0xff]));

    using storage = new BunSQLiteStorage(databasePath);
    await using recovered = new Engine({ storage });
    recovered.register(parkedWorkflow);

    const handles = await recovered.recoverAll();

    expect(handles.map((handle) => handle.id)).toEqual([HEALTHY_ID]);
    const corruptSummary = await recovered.get(CORRUPT_ID);
    expect(corruptSummary?.status).toBe('failed');
    expect(corruptSummary?.error).toBe(
      new PersistedDataCorruptError(KEYS.event(CORRUPT_ID, 0)).message,
    );
    await handles[0]!.signal('continue');
    expect(await handles[0]!.result()).toBe('resumed');
    expect(await verifyEventLog(storage, CORRUPT_ID)).toEqual({
      valid: false,
      firstInvalidSequence: 0,
    });
    expect(await verifyEventLog(storage, HEALTHY_ID)).toEqual({ valid: true });
  });

  it('recovers a run whose event row was rewritten, because only verifyEventLog checks the chain', async () => {
    const databasePath = await parkTwoWorkflowsOnDisk();
    await rewriteRow(databasePath, KEYS.event(CORRUPT_ID, 0), (bytes) => {
      const entry = decode(bytes) as Record<string, unknown>;
      return encode({ ...entry, timestamp: Number(entry['timestamp']) + 1 });
    });

    using storage = new BunSQLiteStorage(databasePath);
    await using recovered = new Engine({ storage });
    recovered.register(parkedWorkflow);

    const handles = await recovered.recoverAll();

    expect(handles.map((handle) => handle.id)).toEqual([CORRUPT_ID, HEALTHY_ID]);
    await handles[0]!.signal('continue');
    expect(await handles[0]!.result()).toBe('resumed');
    // The run finished and appended row 1, which links to row 0 as it was written.
    expect(await verifyEventLog(storage, CORRUPT_ID)).toEqual({
      valid: false,
      firstInvalidSequence: 1,
    });
  });

  it('reports the first sequence when the first row no longer decodes', async () => {
    const databasePath = await runTwoSignalWorkflow();
    await rewriteRow(databasePath, KEYS.event('tampered', 0), () => new Uint8Array());

    using storage = new BunSQLiteStorage(databasePath);
    expect(await verifyEventLog(storage, 'tampered')).toEqual({
      valid: false,
      firstInvalidSequence: 0,
    });
  });
});
