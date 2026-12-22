/**
 * The multi-engine fencing suite (COR-3053): one test per row of the fencing matrix and mode, run
 * on the backend a fixture passes to {@link defineFencingSuite}. Each backend's fixture is the
 * file `FENCING_BACKENDS` names for it: Bun SQLite in Weft, Postgres in `testing/weft-postgres`.
 *
 * Every scenario runs real Bun processes, each with its own engine and its own storage connection,
 * against one shared store. The test owns each process's clock and maintenance ticks through the
 * control API in `multi-engine-fencing.test-support.ts`, so a claim or lease expires only when the
 * test moves a clock, never on real time. What each process did is read back from its own effect,
 * write and warning files and from the shared store.
 *
 * @module testing/multi-engine-fencing-scenarios.test-support
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Storage } from '../embedded/storage/src/index.ts';
import { sleepForTesting } from '../../test-support/embedded/testing/src/fake-timers.ts';
import { HANG_GUARD_MILLISECONDS } from '../../test-support/embedded/testing/src/hang-guard.ts';
import {
  outcomeOf,
  rethrow,
} from '../../test-support/embedded/testing/src/module-scope-scenario.ts';
import { awakeTurns, quietFor } from '../../test-support/embedded/testing/src/wait-until.ts';
import { decodeEpoch } from '../core/engine/lease-codec.ts';
import {
  ENGINE_LEASE_LOST_WARNING_NAME,
  WORKFLOW_CLAIM_LOST_WARNING_NAME,
} from '../core/engine/lease-deposition.ts';
import { decodeWorkflowState } from '../core/engine/validation.ts';
import { WORKFLOW_CLAIM_TAKEOVER_GRACE_MULTIPLIER } from '../core/engine/workflow-claim-transitions.ts';
import type { WorkflowState } from '../core/types.ts';
import { KEYS } from '../storage/keys.ts';
import {
  CLAIM_RENEW_INTERVAL_MS,
  CLAIM_TTL_MS,
  FENCING_BACKENDS,
  FENCING_SCENARIOS,
  fencingEntrypointSource,
  LEASE_TTL_MS,
  RUN_ID_PREFIX,
  type EffectLine,
  type FencingBackend,
  type FencingMode,
  type FencingProcessEnvironment,
  type FencingScenario,
  type OpenFencingStorage,
  type ReportLine,
  type WriteLine,
} from './multi-engine-fencing.test-support.ts';
import { spawnServerSubprocess, type SubprocessServerHandle } from './subprocess-engine.ts';

/** How a fixture runs the suite on its backend. */
export type FencingBackendHarness = {
  readonly backend: FencingBackend;
  /**
   * The shared store's location for a scenario whose directory is `directory`: a file path or a
   * server URL. `null` when this machine cannot reach the backend; the suite then registers its
   * tests as skipped.
   */
  readonly location: ((directory: string) => string) | null;
  /** The URL of the module that exports `openFencingStorage`, which every process imports. */
  readonly storageModule: string;
  /** The same `openFencingStorage`, for the test's own connection to the store. */
  readonly open: OpenFencingStorage;
};

async function disposeStorage(storage: Storage): Promise<void> {
  const disposable = storage as Partial<AsyncDisposable & Disposable>;
  const disposeAsync = disposable[Symbol.asyncDispose];
  if (disposeAsync !== undefined) await disposeAsync.call(storage);
  else disposable[Symbol.dispose]?.call(storage);
}

/** Where every scenario's clocks start. */
const START = 1_000_000;

/** The first instant a claim or lease last written at `writtenAt` is expired for a successor. */
function pastExpiry(mode: FencingMode, writtenAt = START): number {
  if (mode === 'lease') return writtenAt + LEASE_TTL_MS + 1;
  return (
    writtenAt +
    CLAIM_TTL_MS +
    WORKFLOW_CLAIM_TAKEOVER_GRACE_MULTIPLIER * CLAIM_RENEW_INTERVAL_MS +
    1
  );
}

const EXPECTED_RESULT = { results: [10, 20, 30] };

type CommandOutcome =
  | { ok: true; value: unknown }
  | { ok: false; error: { name: string; message: string; workflowId: string | null } };

/** One fixture process: its server handle, its pid, and the control API its entrypoint serves. */
class FencingProcess {
  readonly name: string;
  readonly #handle: SubprocessServerHandle;
  #pid: number | undefined;
  #suspended = false;
  #exited = false;

  constructor(name: string, handle: SubprocessServerHandle) {
    this.name = name;
    this.#handle = handle;
  }

  async attempt(command: string, body: Record<string, unknown> = {}): Promise<CommandOutcome> {
    const response = await fetch(`${this.#handle.url}${command}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return (await response.json()) as CommandOutcome;
  }

  async call(command: string, body: Record<string, unknown> = {}): Promise<unknown> {
    const outcome = await this.attempt(command, body);
    if (!outcome.ok) {
      throw new Error(
        `${this.name} ${command} failed: ${outcome.error.name}: ${outcome.error.message}\n${this.#handle.stderr}`,
      );
    }
    return outcome.value;
  }

  async #processId(): Promise<number> {
    this.#pid ??= (await this.call('pid')) as number;
    return this.#pid;
  }

  /** SIGSTOP: the process stays alive and holds whatever it was doing, timers included. */
  async suspend(): Promise<void> {
    process.kill(await this.#processId(), 'SIGSTOP');
    this.#suspended = true;
  }

  /** SIGCONT after {@link suspend}. */
  async continue(): Promise<void> {
    process.kill(await this.#processId(), 'SIGCONT');
    this.#suspended = false;
  }

  /** SIGKILL, as a crash: nothing is released. */
  async crash(): Promise<void> {
    this.#handle.process.kill('SIGKILL');
    await this.#handle.process.exited;
    this.#exited = true;
  }

  async stop(): Promise<void> {
    if (this.#exited) return;
    // A stopped process ignores SIGTERM until it is continued.
    if (this.#suspended && this.#pid !== undefined) process.kill(this.#pid, 'SIGCONT');
    this.#suspended = false;
    await this.#handle.stop();
    this.#exited = true;
  }
}

const activeFixtures = new Set<Fixture>();

/** One scenario's shared store, its directory, and the processes it started. */
class Fixture {
  readonly directory: string;
  readonly mode: FencingMode;
  readonly #harness: FencingBackendHarness;
  readonly #location: string;
  readonly #scope: string;
  readonly #entrypoint: string;
  readonly #processes: FencingProcess[] = [];
  #storage: Storage | undefined;

  constructor(
    harness: FencingBackendHarness,
    location: (directory: string) => string,
    mode: FencingMode,
    name: string,
  ) {
    this.#harness = harness;
    this.mode = mode;
    this.directory = join(tmpdir(), `weft-fencing-${name}-${crypto.randomUUID()}`);
    mkdirSync(this.directory, { recursive: true });
    this.#entrypoint = join(this.directory, 'entrypoint.ts');
    this.#scope = `weft_fencing_${crypto.randomUUID().replaceAll('-', '')}`;
    this.#location = location(this.directory);
    activeFixtures.add(this);
  }

  /** The test's own connection to the shared store, opened before any process so the schema exists. */
  async store(): Promise<Storage> {
    if (this.#storage === undefined) {
      this.#storage = await this.#harness.open(this.#location, this.#scope);
      await this.#storage.get('fixture-ready');
    }
    return this.#storage;
  }

  async spawn(
    name: string,
    options: { now: number; gateStep?: number; boot?: boolean },
  ): Promise<FencingProcess> {
    await this.store();
    if (!existsSync(this.#entrypoint))
      await Bun.write(this.#entrypoint, fencingEntrypointSource(this.#harness.storageModule));
    const environment: FencingProcessEnvironment = {
      WEFT_FIXTURE_DIRECTORY: this.directory,
      WEFT_PROCESS_NAME: name,
      WEFT_BACKEND: this.#harness.backend,
      WEFT_OWNERSHIP: this.mode,
      WEFT_START_NOW: String(options.now),
      WEFT_STORAGE_SCOPE: this.#scope,
      ...(options.gateStep === undefined ? {} : { WEFT_GATE_STEP: String(options.gateStep) }),
    };
    const handle = await spawnServerSubprocess({
      entrypoint: this.#entrypoint,
      databasePath: this.#location,
      // The only deadline is the hang guard: a loaded host can take long to boot a process.
      startupTimeoutMs: HANG_GUARD_MILLISECONDS,
      env: { ...environment },
    });
    const child = new FencingProcess(name, handle);
    this.#processes.push(child);
    if (options.boot !== false) await child.call('boot');
    return child;
  }

  async state(workflowId: string): Promise<WorkflowState | null> {
    const bytes = await this.#read(KEYS.workflow(workflowId));
    return bytes === null ? null : decodeWorkflowState(bytes);
  }

  async #read(key: string): Promise<Uint8Array | null> {
    const storage = await this.store();
    return storage.get(key);
  }

  /** The stored result of a run, once it has completed. */
  async resultOf(workflowId: string): Promise<unknown> {
    const state = await this.completed(workflowId);
    return state.result;
  }

  async claimHolder(workflowId: string): Promise<Uint8Array | null> {
    return this.#read(KEYS.workflowOwnerHolder(workflowId));
  }

  async ownerEpoch(workflowId: string): Promise<number | null> {
    const bytes = await this.#read(KEYS.workflowOwnerEpoch(workflowId));
    return bytes === null ? null : decodeEpoch(bytes);
  }

  /** Resolves once the run is completed in the shared store; throws if it reaches another terminal status. */
  async completed(workflowId: string): Promise<WorkflowState> {
    for await (const _turn of awakeTurns({ message: `${workflowId} to complete` })) {
      const state = await this.state(workflowId);
      if (state?.status === 'completed') return state;
      if (state !== null && state.status !== 'running' && state.status !== 'pending') {
        throw new Error(`${workflowId} ended ${state.status}: ${state.error ?? ''}`);
      }
      await sleepForTesting(10);
    }
    throw new Error(`${workflowId} never completed`);
  }

  async until(condition: () => boolean, message: string): Promise<void> {
    for await (const _turn of awakeTurns({ message })) {
      if (condition()) return;
      await sleepForTesting(10);
    }
  }

  gateReached(processName: string, workflowId: string): boolean {
    return existsSync(join(this.directory, `gate-${processName}-${workflowId}`));
  }

  #lines<T>(stream: string, processName: string): T[] {
    const path = join(this.directory, `${stream}-${processName}.jsonl`);
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as T);
  }

  /** The steps a process dispatched for one run, in order. */
  steps(processName: string, workflowId: string): number[] {
    return this.#lines<EffectLine>('effects', processName)
      .filter((line) => line.workflowId === workflowId)
      .map((line) => line.step);
  }

  writes(processName: string, workflowId: string): WriteLine[] {
    return this.#lines<WriteLine>('writes', processName).filter((line) =>
      line.workflowIds.includes(workflowId),
    );
  }

  warnings(processName: string): ReportLine[] {
    return this.#lines<ReportLine>('warnings', processName);
  }

  errors(processName: string): ReportLine[] {
    return this.#lines<ReportLine>('errors', processName);
  }

  async dispose(): Promise<void> {
    activeFixtures.delete(this);
    await Promise.all(this.#processes.map((child) => child.stop()));
    const storage = this.#storage;
    this.#storage = undefined;
    if (storage !== undefined) await disposeStorage(storage);
    rmSync(this.directory, { force: true, recursive: true });
  }
}

async function disposeActiveFixtures(): Promise<void> {
  await Promise.all([...activeFixtures].map((fixture) => fixture.dispose()));
}

function runId(index: number): string {
  return `${RUN_ID_PREFIX}${index}`;
}

/** The warning a process records when it learns it lost the run's claim or the store's lease. */
function lossWarnings(fixture: Fixture, processName: string, workflowId: string): ReportLine[] {
  return fixture
    .warnings(processName)
    .filter((warning) =>
      fixture.mode === 'lease'
        ? warning.name === ENGINE_LEASE_LOST_WARNING_NAME
        : warning.name === WORKFLOW_CLAIM_LOST_WARNING_NAME && warning.workflowId === workflowId,
    );
}

/** Boots `owner` on a run, gated at step 2, and returns once step 2 is in flight there. */
async function startGatedRun(fixture: Fixture, owner: FencingProcess, workflowId: string) {
  await owner.call('start', { workflowId });
  await fixture.until(
    () => fixture.gateReached(owner.name, workflowId),
    `${owner.name} to dispatch step 2 of ${workflowId}`,
  );
  expect(fixture.steps(owner.name, workflowId)).toEqual([1, 2]);
}

/** Has `successor`, with its clock past expiry, take the run over and finish it. */
async function takeOverAndFinish(
  fixture: Fixture,
  successor: FencingProcess,
  workflowId: string,
): Promise<WorkflowState> {
  // A 'lease' successor took the store-wide lease when it booted; a 'workflow-lease' one reclaims
  // the expired claim on its maintenance tick.
  if (fixture.mode === 'lease') await successor.call('recover-all');
  else await successor.call('maintenance');
  const finished = await fixture.completed(workflowId);
  expect(finished.result).toEqual(EXPECTED_RESULT);
  // Under 'workflow-lease' the terminal write names the engine that committed it.
  if (fixture.mode === 'workflow-lease') {
    expect(finished.terminalCommittedBy).toBe((await successor.call('engine-id')) as string);
  }
  return finished;
}

/** Row 1: two processes start, then resume, the same run at once. */
async function concurrentStart(fixture: Fixture): Promise<void> {
  const first = await fixture.spawn('first', { now: START });
  const second = await fixture.spawn('second', { now: START });

  // The uninterrupted run the contended ones are compared with.
  const baseline = runId(0);
  await first.call('start', { workflowId: baseline });
  const uninterrupted = await fixture.resultOf(baseline);
  expect(uninterrupted).toEqual(EXPECTED_RESULT);

  const started = runId(1);
  const starts = await Promise.all([
    first.attempt('start', { workflowId: started }),
    second.attempt('start', { workflowId: started }),
  ]);
  // A start creates the run and takes its claim in one atomic write: depending on where the two
  // interleave, the loser finds the claim taken or the run already created.
  expectOneWinner(starts, ['WorkflowClaimUnavailableError', 'WorkflowAlreadyExistsError']);
  expect(await fixture.resultOf(started)).toEqual(uninterrupted);
  expectRunOnceByOneProcess(fixture, [first, second], started, [1, 2, 3]);

  // A run parked on a signal by an owner that then shut down cleanly, releasing its claim: both
  // contenders resume it at once. (`resume` takes a free claim; an expired one held by a crashed
  // owner is taken over by recovery and maintenance, the rows below.)
  const resumed = runId(2);
  const departed = await parkAndDepart(fixture, [resumed]);
  const resumes = await Promise.all([
    first.attempt('resume', { workflowId: resumed }),
    second.attempt('resume', { workflowId: resumed }),
  ]);
  expectOneWinner(resumes, ['WorkflowClaimUnavailableError']);
  const winner = resumes[0]?.ok ? first : second;
  await winner.call('signal', { workflowId: resumed });
  expect(await fixture.resultOf(resumed)).toEqual(uninterrupted);
  expect(fixture.steps(departed.name, resumed)).toEqual([1]);
  expectRunOnceByOneProcess(fixture, [first, second], resumed, [2, 3]);
}

/** One outcome ran; the other failed with one of `loserErrors`. */
function expectOneWinner(outcomes: CommandOutcome[], loserErrors: string[]): void {
  expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
  const losers = outcomes.flatMap((outcome) => (outcome.ok ? [] : [outcome.error]));
  expect(losers).toHaveLength(1);
  expect(loserErrors).toContain(losers[0]?.name ?? '');
}

/** Exactly one of `contenders` dispatched each of `steps` for the run, once, and the others none. */
function expectRunOnceByOneProcess(
  fixture: Fixture,
  contenders: FencingProcess[],
  workflowId: string,
  steps: number[],
): void {
  const dispatched = contenders.map((child) => fixture.steps(child.name, workflowId));
  expect(dispatched.filter((list) => list.length > 0)).toEqual([steps]);
}

/** Row 2: two processes run recovery over the same open runs at once. */
async function concurrentRecovery(fixture: Fixture): Promise<void> {
  if (fixture.mode === 'workflow-lease') await concurrentClaimRecovery(fixture);
  else await concurrentLeaseRecovery(fixture);
}

/** Starts runs on `owner` parked on their signal after step 1, then shuts it down cleanly. */
async function parkAndDepart(fixture: Fixture, runs: string[]): Promise<FencingProcess> {
  const departed = await fixture.spawn('departed', { now: START });
  for (const workflowId of runs) {
    await departed.call('start', { workflowId, park: true });
    for await (const _turn of awakeTurns({ message: `${workflowId} to park` })) {
      const state = await fixture.state(workflowId);
      if (state?.waitingForSignals?.includes('go') === true) break;
      await sleepForTesting(10);
    }
  }
  await departed.call('dispose');
  for (const workflowId of runs) expect(await fixture.claimHolder(workflowId)).toBeNull();
  return departed;
}

/**
 * `'workflow-lease'`: runs released by an owner that shut down cleanly are recovered by both
 * contenders' `recoverAll` at once, and runs stranded by a crashed owner are reclaimed by both
 * contenders' maintenance ticks at once. Recovery takes only a free claim; an expired one is the
 * reclaim scan's (see `workflow-claim-deployment-scenarios.test.ts`).
 */
async function concurrentClaimRecovery(fixture: Fixture): Promise<void> {
  const released = [runId(1), runId(2), runId(3)];
  const stranded = [runId(4), runId(5)];
  const departed = await parkAndDepart(fixture, released);
  const crashed = await fixture.spawn('crashed', { now: START, gateStep: 2 });
  for (const workflowId of stranded) await startGatedRun(fixture, crashed, workflowId);
  await crashed.crash();

  const later = pastExpiry(fixture.mode);
  const first = await fixture.spawn('first', { now: later });
  const second = await fixture.spawn('second', { now: later });
  const contenders = [first, second];
  await Promise.all(contenders.map((child) => child.call('recover-all')));
  for (const workflowId of released) {
    const holders: FencingProcess[] = [];
    for (const child of contenders) {
      if ((await child.call('claim-epoch', { workflowId })) !== null) holders.push(child);
    }
    expect(holders).toHaveLength(1);
    await holders[0]?.call('signal', { workflowId });
  }
  await Promise.all(contenders.map((child) => child.call('maintenance')));

  for (const workflowId of [...released, ...stranded]) {
    expect(await fixture.resultOf(workflowId)).toEqual(EXPECTED_RESULT);
    // Step 1 committed before the owner left; steps 2 and 3 run once, by one contender.
    expectRunOnceByOneProcess(fixture, contenders, workflowId, [2, 3]);
  }
  for (const workflowId of released) expect(fixture.steps(departed.name, workflowId)).toEqual([1]);
}

/**
 * `'lease'`: over runs a crashed lease holder left open, both contenders construct their engine
 * with `new Engine(...)`, which takes no lease, and call `recoverAll` at the same time. The one
 * whose `recoverAll` takes the store-wide lease recovers every run. The other's `recoverAll` waits
 * for the lease and returns only after the holder is disposed, finding nothing left to recover.
 */
async function concurrentLeaseRecovery(fixture: Fixture): Promise<void> {
  const runs = [runId(1), runId(2), runId(3)];
  // A crashed owner leaves every run open after its first step, with step 2 dispatched.
  const crashed = await fixture.spawn('crashed', { now: START, gateStep: 2 });
  for (const workflowId of runs) await startGatedRun(fixture, crashed, workflowId);
  await crashed.crash();

  // Each engine is built without taking the lease, so its `recoverAll` is what takes it.
  const later = pastExpiry(fixture.mode);
  const first = await fixture.spawn('first', { now: later, boot: false });
  const second = await fixture.spawn('second', { now: later, boot: false });
  await Promise.all([first, second].map((child) => child.call('boot', { construct: true })));

  // Both recover at once. One takes the lease and recovers every run; the other waits for it.
  let holderDisposed = false;
  const settledBeforeDisposal = new Set<string>();
  const recoveries = [first, second].map((child) =>
    child.call('recover-all').then(() => {
      if (!holderDisposed) settledBeforeDisposal.add(child.name);
      return child;
    }),
  );
  const holder = await Promise.race(recoveries);
  const waiter = holder === first ? second : first;
  for (const workflowId of runs) {
    expect(await fixture.resultOf(workflowId)).toEqual(EXPECTED_RESULT);
  }
  // The waiter is still inside its `recoverAll`, waiting for the lease, and has done nothing.
  expect([...settledBeforeDisposal]).toEqual([holder.name]);
  for (const workflowId of runs) {
    expect(fixture.steps(holder.name, workflowId)).toEqual([2, 3]);
    expect(fixture.steps(waiter.name, workflowId)).toEqual([]);
    expect(fixture.writes(waiter.name, workflowId)).toEqual([]);
  }

  // Once the holder shuts down and releases the lease, the waiter takes it, and finds nothing open.
  holderDisposed = true;
  await holder.call('dispose');
  await Promise.all(recoveries);
  const health = (await waiter.call('lease-health')) as { holdsLease: boolean };
  expect(health.holdsLease).toBe(true);
  for (const workflowId of runs) {
    expect(fixture.steps(waiter.name, workflowId)).toEqual([]);
    expect(
      fixture.writes(waiter.name, workflowId).filter((write) => write.outcome === 'committed'),
    ).toEqual([]);
  }
}

/**
 * The evidence common to both stale-owner rows: after the takeover, `stale` dispatched nothing
 * beyond the step in flight when it was cut off, committed nothing for the run, and its own
 * attempt to commit that step failed.
 */
function expectStaleOwnerFenced(
  fixture: Fixture,
  stale: FencingProcess,
  successor: FencingProcess,
  workflowId: string,
  writesBeforeTakeover: number,
): void {
  expect(fixture.steps(stale.name, workflowId)).toEqual([1, 2]);
  expect(fixture.steps(successor.name, workflowId)).toEqual([2, 3]);
  const staleWrites = fixture.writes(stale.name, workflowId).slice(writesBeforeTakeover);
  expect(staleWrites.filter((write) => write.outcome === 'committed')).toEqual([]);
  expect(lossWarnings(fixture, stale.name, workflowId).length).toBeGreaterThan(0);
}

/**
 * Waits for the stale owner's commit of the in-flight step to reach the store after the takeover,
 * and asserts the store refused it. A write the partition cut off never reached the store, so it
 * is not the attempt.
 */
async function expectStaleCommitRejected(
  fixture: Fixture,
  stale: FencingProcess,
  workflowId: string,
  writesBeforeTakeover: number,
): Promise<void> {
  const attempts = () =>
    fixture
      .writes(stale.name, workflowId)
      .slice(writesBeforeTakeover)
      .filter((write) => write.checkpoint && write.outcome !== 'partitioned');
  await fixture.until(() => attempts().length > 0, `${stale.name} to commit its in-flight step`);
  expect(attempts()[0]?.outcome).toBe('rejected');
}

/** Row 3: the owner is stopped mid-turn, loses its claim, and is continued after the takeover. */
async function stoppedOwner(fixture: Fixture): Promise<void> {
  const workflowId = runId(1);
  const owner = await fixture.spawn('owner', { now: START, gateStep: 2 });
  await startGatedRun(fixture, owner, workflowId);
  const writesBeforeTakeover = fixture.writes(owner.name, workflowId).length;
  await owner.suspend();

  const successor = await fixture.spawn('successor', { now: pastExpiry(fixture.mode) });
  const finished = await takeOverAndFinish(fixture, successor, workflowId);
  expect(finished.result).toEqual(EXPECTED_RESULT);

  await owner.continue();
  await owner.call('open-gate', { workflowId });
  await expectStaleCommitRejected(fixture, owner, workflowId, writesBeforeTakeover);
  await fixture.until(
    () => lossWarnings(fixture, owner.name, workflowId).length > 0,
    `${owner.name} to report the loss`,
  );
  // fixed delay: negative assertion — nothing marks a step the stale owner did not dispatch, so this bounds how long a wrongly-continued run is given to dispatch step 3 before the effects are read.
  await quietFor(100);
  expectStaleOwnerFenced(fixture, owner, successor, workflowId, writesBeforeTakeover);
  expect(await fixture.state(workflowId)).toEqual(finished);
}

/** Row 4: the owner's storage connection fails until its claim expires, then recovers. */
async function partitionedOwner(fixture: Fixture): Promise<void> {
  const workflowId = runId(1);
  const owner = await fixture.spawn('owner', { now: START, gateStep: 2 });
  await startGatedRun(fixture, owner, workflowId);
  await owner.call('partition', { on: true });
  const writesBeforeTakeover = fixture.writes(owner.name, workflowId).length;

  // The owner's own maintenance runs on through the partition until its claim has expired.
  await owner.call('set-now', { now: START + CLAIM_RENEW_INTERVAL_MS });
  await owner.attempt('maintenance');
  await owner.call('set-now', { now: pastExpiry(fixture.mode) });
  await owner.attempt('maintenance');

  const successor = await fixture.spawn('successor', { now: pastExpiry(fixture.mode) });
  const finished = await takeOverAndFinish(fixture, successor, workflowId);

  // The connection recovers while step 2 is still in flight; finishing it, the owner tries to
  // commit under the claim or lease it held before the partition.
  await owner.call('partition', { on: false });
  await owner.call('open-gate', { workflowId });
  await expectStaleCommitRejected(fixture, owner, workflowId, writesBeforeTakeover);
  await owner.attempt('maintenance');
  await fixture.until(
    () => lossWarnings(fixture, owner.name, workflowId).length > 0,
    `${owner.name} to report the loss`,
  );
  // fixed delay: negative assertion — see the stopped-owner row.
  await quietFor(100);
  expectStaleOwnerFenced(fixture, owner, successor, workflowId, writesBeforeTakeover);
  expect(await fixture.state(workflowId)).toEqual(finished);
}

/** Row 5: the owner's renewal fails once and recovers before expiry; nobody takes over. */
async function transientRenewalFailure(fixture: Fixture): Promise<void> {
  const workflowId = runId(1);
  const owner = await fixture.spawn('owner', { now: START, gateStep: 2 });
  await startGatedRun(fixture, owner, workflowId);

  await owner.call('partition', { on: true });
  await owner.call('set-now', { now: START + CLAIM_RENEW_INTERVAL_MS });
  await owner.attempt('maintenance');
  await owner.call('partition', { on: false });
  const renewedAt = START + 2 * CLAIM_RENEW_INTERVAL_MS;
  await owner.call('set-now', { now: renewedAt });
  await owner.call('maintenance');

  // Past the expiry the first claim had, before the one the renewal wrote.
  const successor = await fixture.spawn('successor', { now: pastExpiry(fixture.mode) });
  expect(pastExpiry(fixture.mode)).toBeLessThan(pastExpiry(fixture.mode, renewedAt));
  await successor.call('maintenance');
  await successor.call('recover-all');

  await owner.call('open-gate', { workflowId });
  expect(await fixture.resultOf(workflowId)).toEqual(EXPECTED_RESULT);
  expect(fixture.steps(owner.name, workflowId)).toEqual([1, 2, 3]);
  expect(fixture.steps(successor.name, workflowId)).toEqual([]);
  expect(lossWarnings(fixture, owner.name, workflowId)).toEqual([]);
  expect(await fixture.ownerEpoch(workflowId)).toBe(1);
}

const SCENARIO_BODIES: Record<FencingScenario['id'], (fixture: Fixture) => Promise<void>> = {
  'concurrent-start': concurrentStart,
  'concurrent-recovery': concurrentRecovery,
  'stopped-owner': stoppedOwner,
  'partitioned-owner': partitionedOwner,
  'transient-renewal-failure': transientRenewalFailure,
};

function outcomeKey(scenario: FencingScenario['id'], mode: FencingMode): string {
  return `${scenario} ${mode}`;
}

/**
 * Runs every scenario on `harness`'s backend and registers one test per scenario and mode. Each
 * scenario boots real processes, which takes seconds on a loaded host, so a fixture awaits this at
 * module scope, off Bun's five-second per-test clock, and each test rethrows its outcome. When the
 * backend is unreachable the tests are registered as skipped.
 */
export async function defineFencingSuite(harness: FencingBackendHarness): Promise<void> {
  const { location } = harness;
  const outcomes = new Map<string, unknown>();
  if (location !== null) {
    afterEach(disposeActiveFixtures);
    for (const scenario of FENCING_SCENARIOS) {
      for (const mode of scenario.modes) {
        const outcome = await outcomeOf(
          async () => {
            const fixture = new Fixture(harness, location, mode, `${scenario.id}-${mode}`);
            try {
              await SCENARIO_BODIES[scenario.id](fixture);
            } finally {
              await fixture.dispose();
            }
          },
          HANG_GUARD_MILLISECONDS,
          disposeActiveFixtures,
        );
        outcomes.set(outcomeKey(scenario.id, mode), outcome);
      }
    }
  }

  describe.skipIf(location === null)(
    `multi-engine fencing on ${FENCING_BACKENDS[harness.backend].adapter}`,
    () => {
      for (const scenario of FENCING_SCENARIOS) {
        for (const mode of scenario.modes) {
          it(`${scenario.id} (${mode})`, () => {
            rethrow(outcomes.get(outcomeKey(scenario.id, mode)));
          });
        }
      }
    },
  );
}
