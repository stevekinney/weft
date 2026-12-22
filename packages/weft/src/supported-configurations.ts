/**
 * The configurations Weft's operating contract makes a claim about, with the status of each and the
 * test file that is its evidence (COR-3055).
 *
 * The operating contract's "Supported configurations" section and this registry say the same thing,
 * and `supported-configurations-contract.test.ts` fails when they differ. The single-host rows
 * below are the documented table. The multi-engine rows are not listed in that section: their one
 * document source is the contract's "Multi-engine ownership" table, and the contract test compares
 * these rows with it and with the fencing fixtures' own registry.
 *
 * `weft doctor` matches a store against these rows (`diagnostics/support.ts`).
 *
 * @module supported-configurations
 */

/** What Corvidae says about a configuration. */
type ConfigurationStatus = 'Supported' | 'Experimental' | 'Not claimed';

/** The ownership modes a configuration can run with. */
export type ConfigurationOwnership = 'none' | 'workflow-lease' | 'lease';

/** One advertised configuration and the evidence it rests on. */
export interface SupportedConfiguration {
  /** A stable name, used in the contract and in `weft doctor`'s verdict. */
  readonly id: string;
  readonly runtime: string;
  readonly storage: string;
  /** The ownership mode, or `any` for a row that covers every other combination. */
  readonly ownership: ConfigurationOwnership | 'any';
  readonly maintenance: string;
  readonly status: ConfigurationStatus;
  /** Repository-relative paths of the test files that are this row's evidence. */
  readonly gates: readonly string[];
  /** The issues that proved it, or none. */
  readonly issues: readonly string[];
  /** The storage adapter class names `weft doctor` can match this row against. */
  readonly storageAdapters: readonly string[];
}

/** The rows the operating contract's "Supported configurations" section lists, in its order. */
const SINGLE_HOST_CONFIGURATIONS: readonly SupportedConfiguration[] = [
  {
    id: 'bun-sqlite-single-host',
    runtime: 'Bun',
    storage: 'BunSQLiteStorage',
    ownership: 'none',
    maintenance: 'automatic',
    status: 'Supported',
    gates: [
      'packages/weft/src/testing/checkpoint-kill-points.integration.test.ts',
      'packages/weft/tests/upgrade-fixture/upgrade-fixture.test.ts',
    ],
    issues: ['COR-3052', 'COR-3054'],
    storageAdapters: ['BunSQLiteStorage'],
  },
  {
    id: 'cloudflare-durable-object',
    runtime: 'Cloudflare Durable Object (workerd)',
    storage: 'CloudflareDurableObjectSQLiteStorage',
    ownership: 'none',
    maintenance: 'manual, alarm-driven',
    status: 'Supported',
    gates: ['testing/weft-cloudflare/src/weft-durable-object.workerd.integration.test.ts'],
    issues: ['COR-3062', 'COR-3121', 'COR-3138'],
    storageAdapters: ['CloudflareDurableObjectSQLiteStorage'],
  },
  {
    id: 'node-injected-host',
    runtime: 'Node with an injected server host',
    storage: 'MemoryStorage',
    ownership: 'none',
    maintenance: 'automatic',
    status: 'Experimental',
    gates: ['packages/weft/src/server/node-runtime.integration.test.ts'],
    issues: [],
    storageAdapters: [],
  },
  {
    id: 'request-scoped-worker',
    runtime: 'Request-scoped worker (workerd)',
    storage: 'None (no storage adapter)',
    ownership: 'none',
    maintenance: 'host-driven',
    status: 'Experimental',
    gates: ['packages/weft/src/worker/workerd.integration.test.ts'],
    issues: ['COR-2750'],
    storageAdapters: [],
  },
  {
    id: 'indexeddb-browser',
    runtime: 'Browser, WebExtension or Service Worker',
    storage: 'IndexedDBStorage',
    ownership: 'none',
    maintenance: 'host-driven',
    status: 'Experimental',
    gates: [],
    issues: [],
    storageAdapters: ['IndexedDBStorage'],
  },
  {
    id: 'memory-storage',
    runtime: 'Any',
    storage: 'MemoryStorage',
    ownership: 'none',
    maintenance: 'automatic',
    status: 'Not claimed',
    gates: [],
    issues: [],
    storageAdapters: ['MemoryStorage'],
  },
  {
    id: 'unlisted',
    runtime: 'Any other',
    storage: 'Any other',
    ownership: 'any',
    maintenance: 'any',
    status: 'Not claimed',
    gates: [],
    issues: [],
    storageAdapters: [],
  },
];

/** One advertised multi-engine pair: the fixture that runs it, and the issue that proved it. */
const ADVERTISED_MULTI_ENGINE: readonly {
  readonly adapter: string;
  readonly runtime: string;
  readonly gate: string;
}[] = [
  {
    adapter: 'BunSQLiteStorage',
    runtime: 'Bun, processes on one machine sharing one local file',
    gate: 'packages/weft/src/testing/multi-engine-fencing.integration.test.ts',
  },
  {
    adapter: 'PostgresStorage',
    runtime: 'Bun, hosts sharing one server',
    gate: 'testing/weft-postgres/src/multi-engine-fencing-postgres.integration.test.ts',
  },
];

const FENCING_MODES = ['workflow-lease', 'lease'] as const;

/** The multi-engine pairs the "Multi-engine ownership" table advertises, one row each. */
const MULTI_ENGINE_CONFIGURATIONS: readonly SupportedConfiguration[] =
  ADVERTISED_MULTI_ENGINE.flatMap(({ adapter, runtime, gate }) =>
    FENCING_MODES.map((mode): SupportedConfiguration => ({
      id: `${adapter}-${mode}`,
      runtime,
      storage: adapter,
      ownership: mode,
      maintenance: mode === 'lease' ? 'automatic' : 'manual',
      status: 'Supported',
      gates: [gate],
      issues: ['COR-3053'],
      storageAdapters: [adapter],
    })),
  );

/** Every row: the single-host rows, then the multi-engine rows. */
export const SUPPORTED_CONFIGURATIONS: readonly SupportedConfiguration[] = [
  ...SINGLE_HOST_CONFIGURATIONS,
  ...MULTI_ENGINE_CONFIGURATIONS,
];

/**
 * The command that reruns a row's gate from the repository root. Integration files run the way the
 * isolated lane runs them.
 */
export function gateCommand(configuration: SupportedConfiguration): string | null {
  return configuration.gates.length === 0 ? null : `bun test ${configuration.gates.join(' ')}`;
}
