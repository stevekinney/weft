/**
 * The entrypoint a kill-point fixture runs in a real Bun process (COR-3052).
 *
 * It serves one Weft engine over an on-disk SQLite file and parks itself at one chosen point of a
 * run so the test can SIGKILL it there. The point is armed by the environment and disarmed for
 * every later boot by the marker file it writes on arrival, so the rebooted process runs clean on
 * the same file. The points are test-only: they live in a wrapper around the storage and in the
 * fixture's own activities, never in the engine, so no API and no persisted format changes.
 *
 * - `before-batch`: parked after the engine asked to commit the chosen step's checkpoint and
 *   before the storage received the batch.
 * - `in-transaction`: parked inside the storage's write transaction, after the batch's first rows
 *   were written and before COMMIT. The fixture proves it by probing the file from a second
 *   connection while parked.
 * - `after-batch`: parked after the storage committed the batch and before the engine did
 *   anything else with the commit, including its post-commit pruning and worker-upgrade record.
 * - `after-effect`: parked inside an activity after its external effect happened and before it
 *   returned, so its result never reached the engine.
 *
 * @module testing/checkpoint-kill-points.test-support
 */

const repositoryRoot = new URL('../..', import.meta.url);
const indexModuleUrl = new URL('src/index.ts', repositoryRoot).href;
const bunHostModuleUrl = new URL('src/bun-host.ts', repositoryRoot).href;
const serverModuleUrl = new URL('src/server/index.ts', repositoryRoot).href;
const sqliteModuleUrl = import.meta.resolve('../embedded/storage-bun-sqlite/src/index.ts');

/** Where in a run the first process parks itself. */
type KillPoint = 'before-batch' | 'in-transaction' | 'after-batch' | 'after-effect';

/** The file the fixture writes on arrival at its kill point, relative to the fixture directory. */
export const KILL_POINT_MARKER_FILE = 'kill-point-reached.json';

/** What the fixture wrote about its arrival. `locked` and `uncommittedVisible` are in-transaction only. */
export type KillPointMarker = {
  point: KillPoint;
  locked?: boolean;
  uncommittedVisible?: boolean;
};

/** The workflow types the entrypoint registers. */
export type KillPointWorkflowType = 'kill-steps' | 'keyed-order';

/** How the keyed activity's reconciliation verifier answers for a prior dispatch. */
type VerifierMode = 'ledger' | 'not-completed';

export type KillPointEnvironment = {
  WEFT_FIXTURE_DIRECTORY: string;
  WEFT_KILL_POINT?: KillPoint;
  WEFT_KILL_STEP?: string;
  WEFT_CHECKPOINT_HISTORY?: string;
  WEFT_VERIFIER_MODE?: VerifierMode;
};

/** The source of the fixture's entrypoint module. */
export function killPointEntrypointSource(): string {
  return `
import { Engine, activity, workflow } from ${JSON.stringify(indexModuleUrl)};
import { bunServerHost } from ${JSON.stringify(bunHostModuleUrl)};
import { serve } from ${JSON.stringify(serverModuleUrl)};
import { BunSQLiteStorage } from ${JSON.stringify(sqliteModuleUrl)};
import { Database } from 'bun:sqlite';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function readOption(name, fallback) {
  const index = Bun.argv.indexOf(name);
  if (index === -1) return fallback;
  return Bun.argv[index + 1] ?? fallback;
}
const port = Number(readOption('--port', '0'));
const databasePath = readOption('--database', ':memory:');

const directory = Bun.env.WEFT_FIXTURE_DIRECTORY;
if (!directory) throw new Error('missing WEFT_FIXTURE_DIRECTORY');
const killPoint = Bun.env.WEFT_KILL_POINT ?? '';
const killStep = Number(Bun.env.WEFT_KILL_STEP ?? '0');
const verifierMode = Bun.env.WEFT_VERIFIER_MODE ?? 'ledger';
const markerPath = join(directory, ${JSON.stringify(KILL_POINT_MARKER_FILE)});
const effectsDirectory = join(directory, 'effects');
mkdirSync(effectsDirectory, { recursive: true });

// Armed for the first process only: the marker it writes on arrival disarms every later boot.
const armed = killPoint !== '' && !existsSync(markerPath);
const stepCheckpointSuffix = ':ckpt:' + String(killStep).padStart(10, '0');

// Renamed into place, so a reader that sees the marker sees all of it.
function reachKillPoint(details) {
  writeFileSync(markerPath + '.partial', JSON.stringify({ point: killPoint, ...details }));
  renameSync(markerPath + '.partial', markerPath);
}
function parkForever() {
  return new Promise(() => {});
}

function bumpEffect(label) {
  const path = join(effectsDirectory, label + '.txt');
  const next = (existsSync(path) ? Number(readFileSync(path, 'utf8')) : 0) + 1;
  writeFileSync(path, String(next));
  return next;
}
function appendJsonLine(name, value) {
  appendFileSync(join(directory, name), JSON.stringify(value) + '\\n');
}

// The receiving system of the keyed activity: it dedupes by idempotency key and fences on the
// attempt number inside the activity attempt token.
const ledgerPath = join(directory, 'ledger.json');
function readLedger() {
  return existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : {};
}
function attemptOf(token) {
  return Number(String(token).split(':').at(-1));
}
function receiveCharge(key, attemptToken) {
  const ledger = readLedger();
  const attempt = attemptOf(attemptToken);
  const known = ledger[key];
  if (known !== undefined) {
    if (attempt < known.attempt) throw new Error('stale attempt token ' + attemptToken);
    ledger[key] = { ...known, attempt };
    writeFileSync(ledgerPath, JSON.stringify(ledger));
    return { receipt: known.receipt, duplicate: true };
  }
  bumpEffect('charge');
  const receipt = 'receipt:' + key;
  ledger[key] = { receipt, attempt };
  writeFileSync(ledgerPath, JSON.stringify(ledger));
  return { receipt, duplicate: false };
}

const stepActivity = activity({
  name: 'stepActivity',
  execute: async (step) => {
    bumpEffect('step-' + step);
    if (armed && killPoint === 'after-effect' && step === killStep) {
      reachKillPoint({});
      await parkForever();
    }
    return step * 10;
  },
});

const keyedActivity = activity({
  name: 'keyedActivity',
  idempotencyKey: (input) => 'charge:' + input.order,
  execute: async (input, context) => {
    const key = 'charge:' + input.order;
    const received = receiveCharge(key, context?.activityAttemptToken);
    appendJsonLine('dispatches.jsonl', {
      key,
      attemptToken: context?.activityAttemptToken,
      workflowExecutionToken: context?.workflowExecutionToken,
      duplicate: received.duplicate,
    });
    if (armed && killPoint === 'after-effect') {
      reachKillPoint({});
      await parkForever();
    }
    return received.receipt;
  },
  verify: async (result, context) => {
    if (context.phase === 'post-execution-validation') return true;
    appendJsonLine('verifications.jsonl', {
      phase: context.phase,
      key: context.idempotencyKey,
      attempt: context.attempt,
    });
    if (verifierMode === 'not-completed') return 'not-completed';
    const entry = readLedger()[context.idempotencyKey];
    return entry === undefined
      ? 'not-completed'
      : { status: 'completed-with-result', result: entry.receipt };
  },
});

// Parked inside bun:sqlite's synchronous transaction: the last put's value is read there, after
// the batch's earlier rows were written and before COMMIT.
function holdInsideTransaction() {
  const probe = new Database(databasePath);
  let locked = false;
  let uncommittedVisible = false;
  try {
    probe.exec('PRAGMA busy_timeout = 0');
    try {
      probe.exec('BEGIN IMMEDIATE');
      probe.exec('ROLLBACK');
    } catch (error) {
      locked = /locked|busy/i.test(String(error?.message));
    }
    uncommittedVisible =
      probe.query('SELECT 1 AS present FROM kv WHERE key LIKE ?').get('%' + stepCheckpointSuffix) != null;
  } finally {
    probe.close();
  }
  reachKillPoint({ locked, uncommittedVisible });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

function poisonLastPut(operations) {
  const poisoned = operations.map((operation) => ({ ...operation }));
  const index = poisoned.findLastIndex((operation) => operation.type === 'put');
  const last = poisoned[index];
  const value = last.value;
  Object.defineProperty(last, 'value', {
    enumerable: true,
    get() {
      holdInsideTransaction();
      return value;
    },
  });
  return poisoned;
}

async function commitAtKillPoint(operations, commit) {
  if (killPoint === 'before-batch') {
    reachKillPoint({});
    await parkForever();
  }
  if (killPoint === 'in-transaction') return commit(poisonLastPut(operations));
  const result = await commit(operations);
  reachKillPoint({});
  await parkForever();
  return result;
}

const storageKillPoints = ['before-batch', 'in-transaction', 'after-batch'];
function isChosenCheckpointBatch(operations) {
  return (
    armed &&
    storageKillPoints.includes(killPoint) &&
    operations.some((operation) => operation.type === 'put' && operation.key.endsWith(stepCheckpointSuffix))
  );
}

const realStorage = new BunSQLiteStorage(databasePath);
const storage = new Proxy(realStorage, {
  get(target, property) {
    const value = Reflect.get(target, property, target);
    if (typeof value !== 'function') return value;
    if (property === 'batch') {
      return async (operations) =>
        isChosenCheckpointBatch(operations)
          ? commitAtKillPoint(operations, (next) => target.batch(next))
          : target.batch(operations);
    }
    if (property === 'conditionalBatch') {
      return async (conditions, operations, deadline) =>
        isChosenCheckpointBatch(operations)
          ? commitAtKillPoint(operations, (next) => target.conditionalBatch(conditions, next, deadline))
          : target.conditionalBatch(conditions, operations, deadline);
    }
    return value.bind(target);
  },
});

const engine = new Engine({
  storage,
  checkpointHistory: Number(Bun.env.WEFT_CHECKPOINT_HISTORY ?? '10'),
});
engine.register(stepActivity);
engine.register(keyedActivity);
engine.register(
  workflow({ name: 'kill-steps' }).execute(async function* (ctx) {
    const results = [];
    for (const step of [1, 2, 3, 4]) results.push(yield* ctx.run('stepActivity', step));
    return { results };
  }),
);
engine.register(
  workflow({ name: 'keyed-order' }).execute(async function* (ctx) {
    const receipt = yield* ctx.run('keyedActivity', { order: 'order-1' });
    return { receipt };
  }),
);
await engine.recoverAll();
const server = serve({ host: bunServerHost, engine, port, hostname: '127.0.0.1' });
console.log('WEFT_SUBPROCESS_READY ' + server.url);

async function stop(exitCode) {
  await server.stop();
  realStorage[Symbol.dispose]();
  process.exit(exitCode);
}
process.on('SIGTERM', () => void stop(0));
process.on('SIGINT', () => void stop(0));
`;
}
