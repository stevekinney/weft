/**
 * Crash recovery of a checkpoint commit, one row of the kill-point outcome matrix per test
 * (COR-3052; the matrix and the repair procedures are in
 * `documentation/reference/crash-recovery.md`).
 *
 * Each scenario runs a real Bun process over an on-disk SQLite file, waits until it has parked at
 * one chosen point (see `checkpoint-kill-points.test-support.ts`), SIGKILLs it there, reads the
 * file from the test process, and restarts a second process on the same file to finish the run.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BunSQLiteStorage } from '../embedded/storage-bun-sqlite/src/index.ts';
import { sleepForTesting } from '../../test-support/embedded/testing/src/fake-timers.ts';
import { HANG_GUARD_MILLISECONDS } from '../../test-support/embedded/testing/src/hang-guard.ts';
import {
  outcomeOf,
  rethrow,
} from '../../test-support/embedded/testing/src/module-scope-scenario.ts';
import { awakeTurns } from '../../test-support/embedded/testing/src/wait-until.ts';
import { HttpClient } from '../client/http-client.ts';
import { deserializeCheckpoint } from '../core/checkpoint.ts';
import {
  buildActivityReconciliationReference,
  readActivityReconciliationRecord,
} from '../core/engine/activity-reconciliation.ts';
import { verifyEventLog } from '../core/event-log-verify.ts';
import { KEYS } from '../storage/keys.ts';
import {
  KILL_POINT_MARKER_FILE,
  killPointEntrypointSource,
  type KillPointEnvironment,
  type KillPointMarker,
  type KillPointWorkflowType,
} from './checkpoint-kill-points.test-support.ts';
import { spawnServerSubprocess, type SubprocessServerHandle } from './subprocess-engine.ts';

const createdFixtures: string[] = [];
let handles: SubprocessServerHandle[] = [];

async function stopHandlesAndRemoveFixtures(): Promise<void> {
  await Promise.all(handles.map((handle) => handle.stop()));
  handles = [];
  for (const fixture of createdFixtures.splice(0)) {
    rmSync(fixture, { force: true, recursive: true });
  }
}

afterEach(stopHandlesAndRemoveFixtures);

/** `outcomeOf` that stops a hung scenario's servers and removes its fixtures when its guard fires. */
function serverScenario(scenario: () => Promise<void>): Promise<unknown> {
  return outcomeOf(scenario, HANG_GUARD_MILLISECONDS, stopHandlesAndRemoveFixtures);
}

const workflowId = 'kill-point-workflow';

type ScenarioOptions = {
  readonly name: string;
  readonly type: KillPointWorkflowType;
  readonly environment?: Omit<KillPointEnvironment, 'WEFT_FIXTURE_DIRECTORY'>;
};

class Scenario {
  readonly directory: string;
  readonly databasePath: string;
  readonly #entrypoint: string;
  readonly #environment: KillPointEnvironment;
  readonly #type: KillPointWorkflowType;

  constructor(options: ScenarioOptions) {
    this.directory = join(tmpdir(), `weft-kill-point-${options.name}-${crypto.randomUUID()}`);
    mkdirSync(this.directory, { recursive: true });
    createdFixtures.push(this.directory);
    this.databasePath = join(this.directory, 'weft.db');
    this.#entrypoint = join(this.directory, 'entrypoint.ts');
    this.#environment = { ...options.environment, WEFT_FIXTURE_DIRECTORY: this.directory };
    this.#type = options.type;
  }

  async #boot(): Promise<SubprocessServerHandle> {
    if (!existsSync(this.#entrypoint)) {
      await Bun.write(this.#entrypoint, killPointEntrypointSource());
    }
    const handle = await spawnServerSubprocess({
      entrypoint: this.#entrypoint,
      databasePath: this.databasePath,
      startupTimeoutMs: 20_000,
      env: { ...this.#environment },
    });
    handles.push(handle);
    return handle;
  }

  /** Boots the first process, starts the workflow, and returns once the process parked and was SIGKILLed. */
  async startAndKill(): Promise<KillPointMarker> {
    const first = await this.#boot();
    await new HttpClient({ baseUrl: first.url }).start(this.#type, null, { id: workflowId });
    const markerPath = join(this.directory, KILL_POINT_MARKER_FILE);
    await waitForFile(markerPath);
    first.process.kill('SIGKILL');
    await first.process.exited;
    expect(first.process.signalCode).toBe('SIGKILL');
    return JSON.parse(readFileSync(markerPath, 'utf8')) as KillPointMarker;
  }

  /** Boots a process on the same file, as after a crash, and returns the workflow's result. */
  async restartAndReadResult(): Promise<unknown> {
    const handle = await this.#boot();
    return readWorkflowResult(handle.url);
  }

  /** Runs the workflow to its end in one process; the baseline the killed runs are compared with. */
  async runUninterrupted(): Promise<unknown> {
    const handle = await this.#boot();
    await new HttpClient({ baseUrl: handle.url }).start(this.#type, null, { id: workflowId });
    return readWorkflowResult(handle.url);
  }

  /** How many times each external effect happened, by effect name. */
  effects(): Record<string, number> {
    const directory = join(this.directory, 'effects');
    return Object.fromEntries(
      readdirSync(directory).map((file) => [
        file.replace(/\.txt$/, ''),
        Number(readFileSync(join(directory, file), 'utf8')),
      ]),
    );
  }

  jsonLines<T>(name: string): T[] {
    const path = join(this.directory, name);
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as T);
  }
}

async function waitForFile(path: string): Promise<void> {
  for await (const _turn of awakeTurns()) {
    if (existsSync(path)) return;
    await sleepForTesting(10);
  }
}

async function readWorkflowResult(baseUrl: string): Promise<unknown> {
  const response = await fetch(`${baseUrl}/v1/workflows/${encodeURIComponent(workflowId)}/result`);
  if (!response.ok) {
    throw new Error(`Result request failed with ${response.status}: ${await response.text()}`);
  }
  return ((await response.json()) as { result: unknown }).result;
}

type StoredState = {
  readonly checkpointStep: number;
  readonly historySteps: number[];
  readonly eventLogValid: boolean;
};

/** What the database file holds for the workflow, read by the test process while no server runs. */
async function readStoredState(databasePath: string): Promise<StoredState> {
  using storage = new BunSQLiteStorage(databasePath);
  const checkpointBytes = await storage.get(KEYS.checkpoint(workflowId));
  if (checkpointBytes === null) throw new Error('Expected a stored checkpoint');
  const historySteps: number[] = [];
  for await (const key of storage.keys(`${KEYS.checkpoint(workflowId)}:`)) {
    historySteps.push(Number(key.split(':').at(-1)));
  }
  const verification = await verifyEventLog(storage, workflowId);
  return {
    checkpointStep: deserializeCheckpoint(checkpointBytes).step,
    historySteps: historySteps.toSorted((left, right) => left - right),
    eventLogValid: verification.valid,
  };
}

// Each scenario boots real server processes, which takes seconds on a loaded host, so it runs
// here at module scope, off Bun's five-second per-test clock, and stops its servers and removes
// its fixtures when it ends; its test rethrows the outcome.

type Baseline = { result: unknown; effects: Record<string, number> };
let uninterruptedSteps: Baseline = { result: undefined, effects: {} };
let uninterruptedKeyed: Baseline = { result: undefined, effects: {} };

const baselineScenario = await serverScenario(async () => {
  try {
    const steps = new Scenario({ name: 'baseline-steps', type: 'kill-steps' });
    uninterruptedSteps = { result: await steps.runUninterrupted(), effects: steps.effects() };
    const keyed = new Scenario({ name: 'baseline-keyed', type: 'keyed-order' });
    uninterruptedKeyed = { result: await keyed.runUninterrupted(), effects: keyed.effects() };
  } finally {
    await stopHandlesAndRemoveFixtures();
  }
});

const beforeBatchScenario = await serverScenario(async () => {
  try {
    const scenario = new Scenario({
      name: 'before-batch',
      type: 'kill-steps',
      environment: { WEFT_KILL_POINT: 'before-batch', WEFT_KILL_STEP: '2' },
    });
    const marker = await scenario.startAndKill();
    expect(marker.point).toBe('before-batch');

    // The checkpoint of step 2 carries the first activity's result. The activity ran; the
    // checkpoint never reached the file.
    expect(await readStoredState(scenario.databasePath)).toEqual({
      checkpointStep: 1,
      historySteps: [1],
      eventLogValid: true,
    });
    expect(scenario.effects()).toEqual({ 'step-1': 1 });

    expect(await scenario.restartAndReadResult()).toEqual(uninterruptedSteps.result);
    // Resumed from the checkpoint of step 1: the activity whose result was lost runs again, and
    // no other activity does.
    expect(scenario.effects()).toEqual({ ...uninterruptedSteps.effects, 'step-1': 2 });
    const resumed = await readStoredState(scenario.databasePath);
    expect(resumed.eventLogValid).toBe(true);
  } finally {
    await stopHandlesAndRemoveFixtures();
  }
});

const afterBatchScenario = await serverScenario(async () => {
  try {
    const scenario = new Scenario({
      name: 'after-batch',
      type: 'kill-steps',
      // Keeping two history entries, so the commit of step 3 prunes the entry of step 1.
      environment: {
        WEFT_KILL_POINT: 'after-batch',
        WEFT_KILL_STEP: '3',
        WEFT_CHECKPOINT_HISTORY: '2',
      },
    });
    const marker = await scenario.startAndKill();
    expect(marker.point).toBe('after-batch');

    // Step 3 is durable; the prune the commit would have run next is not.
    expect(await readStoredState(scenario.databasePath)).toEqual({
      checkpointStep: 3,
      historySteps: [1, 2, 3],
      eventLogValid: true,
    });
    expect(scenario.effects()).toEqual({ 'step-1': 1, 'step-2': 1 });

    expect(await scenario.restartAndReadResult()).toEqual(uninterruptedSteps.result);
    // No activity ran twice, and the later commits left exactly the two history entries the limit
    // asks for, the missed prune's included.
    expect(scenario.effects()).toEqual(uninterruptedSteps.effects);
    const converged = await readStoredState(scenario.databasePath);
    expect(converged.historySteps).toEqual([
      converged.checkpointStep - 1,
      converged.checkpointStep,
    ]);
    expect(converged.eventLogValid).toBe(true);
  } finally {
    await stopHandlesAndRemoveFixtures();
  }
});

const inTransactionScenario = await serverScenario(async () => {
  try {
    const scenario = new Scenario({
      name: 'in-transaction',
      type: 'kill-steps',
      environment: { WEFT_KILL_POINT: 'in-transaction', WEFT_KILL_STEP: '3' },
    });
    const marker = await scenario.startAndKill();

    // The process was parked inside an open write transaction that no reader could see into.
    expect(marker).toEqual({ point: 'in-transaction', locked: true, uncommittedVisible: false });
    expect(await readStoredState(scenario.databasePath)).toEqual({
      checkpointStep: 2,
      historySteps: [1, 2],
      eventLogValid: true,
    });
    expect(scenario.effects()).toEqual({ 'step-1': 1, 'step-2': 1 });

    expect(await scenario.restartAndReadResult()).toEqual(uninterruptedSteps.result);
    // The checkpoint of step 3 carried the second activity's result, so that activity runs again.
    expect(scenario.effects()).toEqual({ ...uninterruptedSteps.effects, 'step-2': 2 });
    const finished = await readStoredState(scenario.databasePath);
    expect(finished.historySteps).toEqual(
      Array.from({ length: finished.checkpointStep }, (_, index) => index + 1),
    );
    expect(finished.eventLogValid).toBe(true);
  } finally {
    await stopHandlesAndRemoveFixtures();
  }
});

type Dispatch = { key: string; attemptToken: string; duplicate: boolean };
type Verification = { phase: string; key: string; attempt: number };

const keyedVerifierScenario = await serverScenario(async () => {
  try {
    const scenario = new Scenario({
      name: 'keyed-verifier',
      type: 'keyed-order',
      environment: { WEFT_KILL_POINT: 'after-effect', WEFT_VERIFIER_MODE: 'ledger' },
    });
    const marker = await scenario.startAndKill();
    expect(marker.point).toBe('after-effect');
    expect(scenario.effects()).toEqual({ charge: 1 });

    expect(await scenario.restartAndReadResult()).toEqual(uninterruptedKeyed.result);

    // The verifier found the effect, so the activity was not dispatched again.
    const [dispatch] = scenario.jsonLines<Dispatch>('dispatches.jsonl');
    expect(scenario.jsonLines<Dispatch>('dispatches.jsonl')).toHaveLength(1);
    expect(scenario.effects()).toEqual(uninterruptedKeyed.effects);
    expect(scenario.jsonLines<Verification>('verifications.jsonl')).toEqual([
      { phase: 'pre-dispatch-reconciliation', key: dispatch!.key, attempt: 1 },
    ]);

    // ...and the engine recorded the activity as completed under its idempotency key.
    const reference = await buildActivityReconciliationReference(
      workflowId,
      'keyedActivity',
      dispatch!.key,
    );
    using storage = new BunSQLiteStorage(scenario.databasePath);
    expect(await readActivityReconciliationRecord(storage, reference.key)).toMatchObject({
      status: 'completed',
      attempt: 1,
      result: (uninterruptedKeyed.result as { receipt: string }).receipt,
    });
  } finally {
    await stopHandlesAndRemoveFixtures();
  }
});

const keyedRetryScenario = await serverScenario(async () => {
  try {
    const scenario = new Scenario({
      name: 'keyed-retry',
      type: 'keyed-order',
      environment: { WEFT_KILL_POINT: 'after-effect', WEFT_VERIFIER_MODE: 'not-completed' },
    });
    const marker = await scenario.startAndKill();
    expect(marker.point).toBe('after-effect');

    expect(await scenario.restartAndReadResult()).toEqual(uninterruptedKeyed.result);

    // The verifier could not say, so the activity ran again, with the same idempotency key and a
    // new attempt token; the receiving system deduped on the key, so the effect happened once.
    const dispatches = scenario.jsonLines<Dispatch>('dispatches.jsonl');
    expect(dispatches).toHaveLength(2);
    const [first, retried] = dispatches as [Dispatch, Dispatch];
    expect(retried.key).toBe(first.key);
    expect(retried.attemptToken).not.toBe(first.attemptToken);
    const tokenPattern = /^(.+:activity:\d+):(\d+)$/;
    const firstParts = tokenPattern.exec(first.attemptToken);
    const retriedParts = tokenPattern.exec(retried.attemptToken);
    expect(retriedParts?.[1]).toBe(firstParts?.[1]);
    expect(Number(firstParts?.[2])).toBe(1);
    expect(Number(retriedParts?.[2])).toBe(2);
    expect([first.duplicate, retried.duplicate]).toEqual([false, true]);
    expect(scenario.jsonLines<Verification>('verifications.jsonl')).toEqual([
      { phase: 'pre-dispatch-reconciliation', key: first.key, attempt: 1 },
    ]);
    expect(scenario.effects()).toEqual(uninterruptedKeyed.effects);
  } finally {
    await stopHandlesAndRemoveFixtures();
  }
});

const unkeyedActivityScenario = await serverScenario(async () => {
  try {
    const scenario = new Scenario({
      name: 'unkeyed-activity',
      type: 'kill-steps',
      environment: { WEFT_KILL_POINT: 'after-effect', WEFT_KILL_STEP: '2' },
    });
    const marker = await scenario.startAndKill();
    expect(marker.point).toBe('after-effect');
    expect(scenario.effects()).toEqual({ 'step-1': 1, 'step-2': 1 });

    expect(await scenario.restartAndReadResult()).toEqual(uninterruptedSteps.result);
    // Nothing recorded the effect, so the activity ran exactly once more.
    expect(scenario.effects()).toEqual({ ...uninterruptedSteps.effects, 'step-2': 2 });
  } finally {
    await stopHandlesAndRemoveFixtures();
  }
});

describe('checkpoint commit kill points', () => {
  it('runs the baselines the killed runs are compared with', () => rethrow(baselineScenario));

  it('resumes from the previous checkpoint after a kill before the step batch is written', () =>
    rethrow(beforeBatchScenario));

  it('re-executes no step after a kill once the batch committed, and a later commit converges the pruned history', () =>
    rethrow(afterBatchScenario));

  it('shows no partial checkpoint after a kill inside the storage transaction', () =>
    rethrow(inTransactionScenario));

  it('keeps a keyed activity effect at one when a reconciliation verifier records it completed', () =>
    rethrow(keyedVerifierScenario));

  it('retries a keyed activity with the same idempotency key and a new attempt token', () =>
    rethrow(keyedRetryScenario));

  it('runs an unkeyed activity exactly once more after a kill before its result persists', () =>
    rethrow(unkeyedActivityScenario));
});
