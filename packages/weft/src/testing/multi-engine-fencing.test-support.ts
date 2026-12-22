/**
 * The entrypoint a multi-engine fencing fixture runs in each real Bun process (COR-3053), and the
 * registry of backends and ownership modes the fixture proves.
 *
 * Each process opens its own connection to one shared store and serves a small control API the
 * test drives: boot the engine, set the process's clock, run one maintenance tick, start, resume
 * or recover runs, cut the storage connection, and open an activity's gate. The engine is built
 * with `Engine.create({ ownership, getNow })` on a clock only the test moves, so a claim or lease
 * expires when the test says so and never on real time. The one exception is `boot` with
 * `construct: true`, which the `'lease'` concurrent-recovery row uses: it builds the engine with
 * `new Engine(...)`, which takes no lease, so the lease is taken inside the first `recoverAll`.
 * `'workflow-lease'` engines use `backgroundTasks: 'manual'`; `'lease'` engines cannot
 * (`Engine.create` rejects that pair), so they run with automatic background tasks and a renewal
 * interval far longer than any scenario, and the test drives each renewal through the lease
 * manager instead.
 *
 * The process opens its store through the module the fixture supplies, which exports
 * {@link OpenFencingStorage} as `openFencingStorage`. Each backend's fixture supplies its own, so
 * Weft names no adapter it does not use at runtime: the Postgres fixture lives in the
 * `testing/weft-postgres` workspace (COR-1780 keeps each adapter's dependency edge to itself).
 *
 * Everything the process observes goes to per-process JSON-lines files in the fixture directory:
 * `effects-<process>` (one line per activity dispatch, the external effect), `writes-<process>`
 * (every storage write touching a fixture run, with whether it committed), `warnings-<process>`
 * and `errors-<process>`. The storage wrapper and the gate are test-only and live here, never in
 * the engine, so no API and no persisted format changes.
 *
 * @module testing/multi-engine-fencing.test-support
 */

import type { Storage } from '../embedded/storage/src/index.ts';

const repositoryRoot = new URL('../..', import.meta.url);
const indexModuleUrl = new URL('src/index.ts', repositoryRoot).href;
const internalsModuleUrl = new URL('src/core/engine/internals.ts', repositoryRoot).href;

/**
 * Opens a fixture process's own connection to the shared store at `location`; `scope` keeps one
 * scenario's data apart from another's where the backend shares a server (a table name).
 */
export type OpenFencingStorage = (location: string, scope: string) => Storage | Promise<Storage>;

/** A shared store the fixture runs its processes against. */
export type FencingBackend = 'bun-sqlite' | 'postgres';

/** An ownership mode that fences engines sharing a store. */
export type FencingMode = 'workflow-lease' | 'lease';

/** One row of the fixture's matrix: a scenario and the modes it runs in. */
export type FencingScenario = {
  readonly id:
    | 'concurrent-start'
    | 'concurrent-recovery'
    | 'stopped-owner'
    | 'partitioned-owner'
    | 'transient-renewal-failure';
  readonly modes: readonly FencingMode[];
};

/** The scenarios, one per row of the COR-3053 matrix, with the modes each runs in. */
export const FENCING_SCENARIOS: readonly FencingScenario[] = [
  { id: 'concurrent-start', modes: ['workflow-lease'] },
  { id: 'concurrent-recovery', modes: ['workflow-lease', 'lease'] },
  { id: 'stopped-owner', modes: ['workflow-lease', 'lease'] },
  { id: 'partitioned-owner', modes: ['workflow-lease', 'lease'] },
  { id: 'transient-renewal-failure', modes: ['workflow-lease'] },
];

/** Where a backend's fixture lives, and the storage adapter it runs as the contract names it. */
export type FencingBackendEntry = {
  readonly adapter: string;
  /** The fixture file, relative to the repository root; it calls `defineFencingSuite` for this backend. */
  readonly fixture: string;
};

/**
 * Every backend some fixture runs. Every backend runs every scenario, so each pairs with every
 * mode some scenario covers.
 */
export const FENCING_BACKENDS: Readonly<Record<FencingBackend, FencingBackendEntry>> = {
  'bun-sqlite': {
    adapter: 'BunSQLiteStorage',
    fixture: 'packages/weft/src/testing/multi-engine-fencing.integration.test.ts',
  },
  postgres: {
    adapter: 'PostgresStorage',
    fixture: 'testing/weft-postgres/src/multi-engine-fencing-postgres.integration.test.ts',
  },
};

/** Every backend and mode pair the fixtures prove, as `<adapter> <mode>`. */
export function registeredFencingPairs(): string[] {
  const modes = new Set(FENCING_SCENARIOS.flatMap((scenario) => scenario.modes));
  return Object.values(FENCING_BACKENDS).flatMap(({ adapter }) =>
    [...modes].map((mode) => `${adapter} ${mode}`),
  );
}

/** Claim timing for `'workflow-lease'`: 1 s renewal, 3 s lifetime (takeover grace is 2 s). */
export const CLAIM_RENEW_INTERVAL_MS = 1_000;
export const CLAIM_TTL_MS = 3_000;

/**
 * Lease timing for `'lease'`. The renewal interval is a real `setInterval`, so it is longer than
 * any scenario runs and never fires; the test renews through the control API instead.
 */
export const LEASE_TTL_MS = 3_600_000;
const LEASE_RENEW_INTERVAL_MS = 3_500_000;

/** The prefix of every fixture run id; the storage wrapper logs writes to keys that contain it. */
export const RUN_ID_PREFIX = 'fence-run-';

/** The workflow type the entrypoint registers: three activity steps, `results` = step × 10. */
const FENCED_WORKFLOW_TYPE = 'fenced-steps';

export type FencingProcessEnvironment = {
  WEFT_FIXTURE_DIRECTORY: string;
  WEFT_PROCESS_NAME: string;
  WEFT_BACKEND: FencingBackend;
  WEFT_OWNERSHIP: FencingMode;
  WEFT_START_NOW: string;
  WEFT_STORAGE_SCOPE: string;
  /** The step whose activity waits for the test to open its gate in this process; unset for none. */
  WEFT_GATE_STEP?: string;
};

/** One activity dispatch a process made. */
export type EffectLine = { workflowId: string; step: number };

/** One storage write a process issued that touched a fixture run. */
export type WriteLine = {
  kind: 'batch' | 'conditionalBatch';
  workflowIds: string[];
  checkpoint: boolean;
  outcome: 'committed' | 'rejected' | 'partitioned' | 'threw';
};

/** A process warning or an unhandled rejection a process recorded. */
export type ReportLine = { name: string; message: string; workflowId: string | null };

/** The source of the fixture's entrypoint module. */
export function fencingEntrypointSource(storageModule: string): string {
  return `
import { Engine, activity, workflow } from ${JSON.stringify(indexModuleUrl)};
import { getInternals } from ${JSON.stringify(internalsModuleUrl)};
import { openFencingStorage } from ${JSON.stringify(storageModule)};
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function readOption(name, fallback) {
  const index = Bun.argv.indexOf(name);
  if (index === -1) return fallback;
  return Bun.argv[index + 1] ?? fallback;
}
const port = Number(readOption('--port', '0'));
const location = readOption('--database', '');

const directory = Bun.env.WEFT_FIXTURE_DIRECTORY;
const processName = Bun.env.WEFT_PROCESS_NAME;
const backend = Bun.env.WEFT_BACKEND;
const ownership = Bun.env.WEFT_OWNERSHIP;
const gateStep = Number(Bun.env.WEFT_GATE_STEP ?? '0');
if (!directory || !processName || !backend || !ownership) throw new Error('missing fixture environment');

// The parent owns this clock: every claim and lease decision reads it.
let now = Number(Bun.env.WEFT_START_NOW);
const getNow = () => now;

function record(stream, value) {
  appendFileSync(join(directory, stream + '-' + processName + '.jsonl'), JSON.stringify(value) + '\\n');
}
function describeError(error) {
  return {
    name: String(error?.name ?? 'Error'),
    message: String(error?.message ?? error),
    workflowId: typeof error?.workflowId === 'string' ? error.workflowId : null,
  };
}
process.on('warning', (warning) => record('warnings', describeError(warning)));
process.on('unhandledRejection', (error) => record('errors', describeError(error)));

const runIdPattern = new RegExp(${JSON.stringify(RUN_ID_PREFIX)} + '[0-9]+', 'g');
function runIdsOf(operations) {
  const ids = new Set();
  for (const operation of operations) {
    for (const match of operation.key.matchAll(runIdPattern)) ids.add(match[0]);
  }
  return [...ids];
}

const realStorage = await openFencingStorage(location, Bun.env.WEFT_STORAGE_SCOPE ?? '');

// A lost connection: while partitioned, every storage call fails before it reaches the store.
let partitioned = false;
function connectionLost() {
  return new Error('simulated lost storage connection (' + processName + ')');
}
const iteratingMethods = new Set(['scan', 'keys', 'scanWithMetadata']);
const passthroughMethods = new Set(['capabilities', 'scoped']);

async function logWrite(kind, operations, write) {
  const workflowIds = runIdsOf(operations);
  const entry = {
    kind,
    workflowIds,
    checkpoint: operations.some((operation) => operation.type === 'put' && operation.key.includes(':ckpt')),
  };
  if (partitioned) {
    if (workflowIds.length > 0) record('writes', { ...entry, outcome: 'partitioned' });
    throw connectionLost();
  }
  try {
    const result = await write();
    if (workflowIds.length > 0) {
      record('writes', { ...entry, outcome: result === false ? 'rejected' : 'committed' });
    }
    return result;
  } catch (error) {
    if (workflowIds.length > 0) record('writes', { ...entry, outcome: 'threw' });
    throw error;
  }
}

const storage = new Proxy(realStorage, {
  get(target, property) {
    const value = Reflect.get(target, property, target);
    if (typeof value !== 'function' || typeof property !== 'string') return value;
    if (property === 'batch') {
      return (operations) => logWrite('batch', operations, () => target.batch(operations));
    }
    if (property === 'conditionalBatch') {
      return (conditions, operations, deadline) =>
        logWrite('conditionalBatch', operations, () =>
          target.conditionalBatch(conditions, operations, deadline),
        );
    }
    if (passthroughMethods.has(property)) return value.bind(target);
    if (iteratingMethods.has(property)) {
      return (...args) => {
        if (!partitioned) return value.apply(target, args);
        return (async function* () {
          throw connectionLost();
        })();
      };
    }
    return (...args) => (partitioned ? Promise.reject(connectionLost()) : value.apply(target, args));
  },
});

// One gate per run: the gated step's activity records its dispatch, then waits for the test.
const gates = new Map();
function gateFor(workflowId) {
  let gate = gates.get(workflowId);
  if (gate === undefined) {
    let open;
    const opened = new Promise((resolve) => {
      open = resolve;
    });
    gate = { opened, open };
    gates.set(workflowId, gate);
  }
  return gate;
}
function writeMarker(name) {
  const path = join(directory, name);
  writeFileSync(path + '.partial', JSON.stringify({ processName }));
  renameSync(path + '.partial', path);
}

const fencedStep = activity({
  name: 'fencedStep',
  execute: async ({ workflowId, step }) => {
    record('effects', { workflowId, step });
    if (step === gateStep) {
      writeMarker('gate-' + processName + '-' + workflowId);
      await gateFor(workflowId).opened;
    }
    return step * 10;
  },
});

// With \`park\`, the run waits for the \`go\` signal after step 1, holding no activity in flight.
const fencedSteps = workflow({ name: ${JSON.stringify(FENCED_WORKFLOW_TYPE)} }).execute(async function* (ctx, input) {
  const results = [];
  for (const step of [1, 2, 3]) {
    results.push(yield* ctx.run('fencedStep', { workflowId: ctx.workflowId, step }));
    if (step === 1 && input?.park === true) yield* ctx.waitForSignal('go');
  }
  return { results };
});

const timing =
  ownership === 'lease'
    ? {
        backgroundTasks: 'automatic',
        leaseTtl: '${LEASE_TTL_MS}ms',
        leaseRenewInterval: '${LEASE_RENEW_INTERVAL_MS}ms',
        leaseWaitTimeout: '${LEASE_TTL_MS * 4}ms',
      }
    : {
        backgroundTasks: 'manual',
        workflowClaimTtl: '${CLAIM_TTL_MS}ms',
        workflowClaimRenewInterval: '${CLAIM_RENEW_INTERVAL_MS}ms',
      };

let engine;
function requireEngine() {
  if (engine === undefined) throw new Error('the engine has not booted');
  return engine;
}

const commands = {
  pid: () => process.pid,
  // \`construct\` builds the engine without taking ownership, so its first \`recoverAll\` takes the
  // store-wide lease (or waits for it) instead of \`Engine.create\`.
  boot: async ({ construct }) => {
    if (construct === true) {
      engine = new Engine({ storage, ownership, getNow, ...timing });
      engine.register(fencedStep);
      engine.register(fencedSteps);
      return true;
    }
    engine = await Engine.create({
      storage,
      ownership,
      getNow,
      recover: false,
      activities: { fencedStep },
      workflows: { ${JSON.stringify(FENCED_WORKFLOW_TYPE)}: fencedSteps },
      ...timing,
    });
    return true;
  },
  'set-now': ({ now: next }) => {
    now = next;
    return now;
  },
  // One maintenance tick. A 'lease' engine renews its store-wide lease here; its interval never fires.
  maintenance: async () => {
    const current = requireEngine();
    if (ownership === 'lease') {
      const manager = getInternals(current).leaseManager;
      await manager?.renewOnce();
      return manager?.health() ?? null;
    }
    await current.runMaintenance();
    return null;
  },
  start: async ({ workflowId, park }) => {
    const input = park === true ? { park: true } : null;
    await requireEngine().start(${JSON.stringify(FENCED_WORKFLOW_TYPE)}, input, { id: workflowId });
    return workflowId;
  },
  signal: async ({ workflowId }) => {
    await requireEngine().getHandle(workflowId).signal('go');
    return true;
  },
  resume: async ({ workflowId }) => {
    await requireEngine().resume(workflowId);
    return workflowId;
  },
  'recover-all': async () => {
    await requireEngine().recoverAll();
    return true;
  },
  partition: ({ on }) => {
    partitioned = on;
    return on;
  },
  'open-gate': ({ workflowId }) => {
    gateFor(workflowId).open();
    return true;
  },
  'engine-id': () => getInternals(requireEngine()).workflowClaimRegistry?.engineId ?? null,
  'lease-health': () => getInternals(requireEngine()).leaseManager?.health() ?? null,
  'claim-epoch': ({ workflowId }) =>
    getInternals(requireEngine()).workflowClaimRegistry?.currentEpoch(workflowId) ?? null,
  dispose: async () => {
    await requireEngine()[Symbol.asyncDispose]();
    engine = undefined;
    return true;
  },
};

const server = Bun.serve({
  port,
  hostname: '127.0.0.1',
  async fetch(request) {
    const name = new URL(request.url).pathname.slice(1);
    const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
    if (command === undefined) return Response.json({ ok: false, error: { name: 'UnknownCommand', message: name } });
    const body = request.method === 'POST' ? await request.json() : {};
    try {
      return Response.json({ ok: true, value: (await command(body)) ?? null });
    } catch (error) {
      return Response.json({ ok: false, error: describeError(error) });
    }
  },
});
console.log('WEFT_SUBPROCESS_READY ' + server.url);

async function stop(exitCode) {
  server.stop(true);
  if (engine !== undefined) engine[Symbol.dispose]();
  if (typeof realStorage[Symbol.asyncDispose] === 'function') await realStorage[Symbol.asyncDispose]();
  else realStorage[Symbol.dispose]?.();
  process.exit(exitCode);
}
process.on('SIGTERM', () => void stop(0));
process.on('SIGINT', () => void stop(0));
`;
}
