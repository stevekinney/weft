import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, test } from 'bun:test';
import { describeSupport } from './diagnostics/support.ts';
import { SUPPORTED_CONFIGURATIONS, gateCommand } from './supported-configurations.ts';
import { sectionText, tableUnderHeading } from './testing/markdown-table.test-support.ts';
import {
  FENCING_BACKENDS,
  registeredFencingPairs,
} from './testing/multi-engine-fencing.test-support.ts';
import { conditionalBatchAdapters } from './testing/storage-adapters.test-support.ts';

/**
 * The operating contract's "Supported configurations" section and the registry in
 * `supported-configurations.ts` must say the same thing (COR-3055). The registry is read, never
 * copied: the section's rows come from the document, the multi-engine rows from the contract's
 * multi-engine table and the fencing fixtures' registry.
 */

const packageDirectory = join(import.meta.dir, '..');
const repositoryRoot = join(packageDirectory, '../..');
const contractDirectory = join(packageDirectory, 'documentation/reference');
const contract = readFileSync(join(contractDirectory, 'operating-contract.md'), 'utf8');

type DocumentedRow = {
  id: string;
  runtime: string;
  storage: string;
  ownership: string;
  maintenance: string;
  status: string;
  gates: string[];
  issues: string[];
};

const code = (cell: string): string => cell.replace(/^`'?|'?`$/gu, '');

/** The repository-relative path each Markdown link in a cell points at. */
function linkedPaths(cell: string): string[] {
  return [...cell.matchAll(/\]\(([^)]+)\)/gu)].map((match) =>
    relative(repositoryRoot, resolve(contractDirectory, match[1] ?? '')),
  );
}

function documentedRows(): DocumentedRow[] {
  return tableUnderHeading(contract, 'Supported configurations').map((cells) => {
    const [id, runtime, storage, ownership, maintenance, status, gate, issue] = cells;
    if (cells.length !== 8) throw new Error(`Unreadable row: ${cells.join(' | ')}`);
    return {
      id: code(id ?? ''),
      runtime: runtime ?? '',
      storage: code(storage ?? ''),
      ownership: code(ownership ?? ''),
      maintenance: maintenance ?? '',
      status: status ?? '',
      gates: linkedPaths(gate ?? ''),
      issues: issue === 'None' ? [] : (issue ?? '').split(', '),
    };
  });
}

/** A multi-engine row names a fencing mode; every other row is documented in the section. */
const isMultiEngine = (ownership: string): boolean =>
  ownership === 'lease' || ownership === 'workflow-lease';
const SINGLE_HOST_CONFIGURATIONS = SUPPORTED_CONFIGURATIONS.filter(
  ({ ownership }) => !isMultiEngine(ownership),
);
const MULTI_ENGINE_CONFIGURATIONS = SUPPORTED_CONFIGURATIONS.filter(({ ownership }) =>
  isMultiEngine(ownership),
);

describe('supported configurations contract', () => {
  const rows = documentedRows();

  test('the section lists exactly the registry rows, with the same fields', () => {
    expect(rows).toEqual(
      SINGLE_HOST_CONFIGURATIONS.map(
        ({ id, runtime, storage, ownership, maintenance, status, gates, issues }) => ({
          id,
          runtime,
          storage,
          ownership,
          maintenance,
          status,
          gates: [...gates],
          issues: [...issues],
        }),
      ),
    );
  });

  test('a Supported row cites a gate file that exists', () => {
    for (const row of SUPPORTED_CONFIGURATIONS) {
      if (row.status !== 'Supported') continue;
      expect({ id: row.id, gates: row.gates.length > 0 }).toEqual({ id: row.id, gates: true });
      expect({ id: row.id, issues: row.issues.length > 0 }).toEqual({ id: row.id, issues: true });
      for (const gate of row.gates) {
        expect({ id: row.id, gate, exists: existsSync(join(repositoryRoot, gate)) }).toEqual({
          id: row.id,
          gate,
          exists: true,
        });
      }
    }
  });

  test('every gate the document cites exists, whatever its status', () => {
    for (const row of rows) {
      for (const gate of row.gates) {
        expect({ id: row.id, gate, exists: existsSync(join(repositoryRoot, gate)) }).toEqual({
          id: row.id,
          gate,
          exists: true,
        });
      }
    }
  });

  test('the multi-engine rows are the pairs the multi-engine table advertises and the fixtures run', () => {
    const registryPairs = MULTI_ENGINE_CONFIGURATIONS.map(
      ({ storage, ownership }) => `${storage} ${ownership}`,
    );
    expect(registryPairs.toSorted()).toEqual(registeredFencingPairs().toSorted());

    const advertised = tableUnderHeading(contract, 'Multi-engine ownership')
      .filter((cells) => (cells[2] ?? '').startsWith('Advertised'))
      .map((cells) => `${code(cells[0] ?? '')} ${code(cells[1] ?? '')}`);
    expect(registryPairs.toSorted()).toEqual(advertised.toSorted());

    for (const row of MULTI_ENGINE_CONFIGURATIONS) {
      const backend = Object.values(FENCING_BACKENDS).find(
        ({ adapter }) => adapter === row.storage,
      );
      expect({ id: row.id, gates: row.gates }).toEqual({
        id: row.id,
        gates: backend === undefined ? [] : [backend.fixture],
      });
    }
  });

  test('the section lists the command that reruns the gate of every Supported row', () => {
    const section = sectionText(contract, 'Supported configurations');
    for (const row of SUPPORTED_CONFIGURATIONS) {
      if (row.status !== 'Supported') continue;
      expect(section).toContain(`- \`${row.id}\`: \`${gateCommand(row)}\``);
    }
  });

  test('no single-host row cites a multi-engine fencing fixture as its gate', () => {
    const fencingFixtures = Object.values(FENCING_BACKENDS).map(({ fixture }) => fixture);
    for (const row of SINGLE_HOST_CONFIGURATIONS) {
      expect({
        id: row.id,
        gates: row.gates.filter((gate) => fencingFixtures.includes(gate)),
      }).toEqual({ id: row.id, gates: [] });
    }
  });

  test('every adapter that can fence, outside the advertised pairs, matches only the unlisted row', () => {
    const advertised = new Set(MULTI_ENGINE_CONFIGURATIONS.map(({ storage }) => storage));
    const unadvertised = conditionalBatchAdapters().filter((adapter) => !advertised.has(adapter));
    expect(unadvertised.length).toBeGreaterThan(0);
    for (const adapter of unadvertised) {
      for (const mode of ['workflow-lease', 'lease'] as const) {
        const ownership = { recordedMode: mode, establishedAt: 1, conditionalBatch: true };
        expect(describeSupport(ownership, adapter)).toMatchObject({
          configuration: 'unlisted',
          status: 'Not claimed',
        });
      }
    }
  });

  test('registry ids are unique', () => {
    const ids = SUPPORTED_CONFIGURATIONS.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
