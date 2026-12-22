import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runNodeTests } from '../test-support/embedded/testing/src/node-runtime.ts';
import { withWorker } from '@lostgradient/workerd-testing';
import { describe, expect, test } from 'bun:test';

/**
 * Load every subpath `package.json` exports on Bun, on Node 22+ and inside workerd, and compare each
 * observed cell with the runtime matrix in the operating contract. Neither list is copied here: the
 * subpaths come from the exports map and the expected cells from the contract, both read at test time.
 */

type Runtime = 'Bun' | 'Node' | 'workerd';
type Cell = { loads: true } | { loads: false; error: string };

const RUNTIMES: readonly Runtime[] = ['Bun', 'Node', 'workerd'];
const packageDirectory = join(import.meta.dir, '..');
const contractPath = join(packageDirectory, 'documentation/reference/operating-contract.md');

function exportedSubpaths(): string[] {
  const manifest: unknown = JSON.parse(
    readFileSync(join(packageDirectory, 'package.json'), 'utf8'),
  );
  if (typeof manifest !== 'object' || manifest === null || !('exports' in manifest)) return [];
  const exportsMap = manifest.exports;
  if (typeof exportsMap !== 'object' || exportsMap === null) return [];
  return Object.keys(exportsMap);
}

function specifierOf(subpath: string): string {
  return subpath === '.' ? '@lostgradient/weft' : `@lostgradient/weft/${subpath.slice(2)}`;
}

/** The matrix table under the contract's "Runtime matrix" heading: subpath, then one cell per runtime. */
function documentedMatrix(): Map<string, Map<Runtime, string>> {
  const lines = readFileSync(contractPath, 'utf8').split('\n');
  const start = lines.findIndex((line) => /^#{2,}\s+Runtime matrix\s*$/u.test(line));
  if (start === -1) throw new Error('The operating contract has no "Runtime matrix" heading.');
  const rows = new Map<string, Map<Runtime, string>>();
  let header: string[] | undefined;
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/u.test(line)) break;
    if (!line.startsWith('|')) {
      if (header !== undefined) break;
      continue;
    }
    const cells = line
      .slice(1, line.lastIndexOf('|'))
      .split('|')
      .map((cell) => cell.trim());
    if (header === undefined) {
      header = cells;
      continue;
    }
    if (cells.every((cell) => /^:?-+:?$/u.test(cell))) continue;
    const subpath = /^`([^`]+)`$/u.exec(cells[0] ?? '')?.[1];
    if (subpath === undefined) throw new Error(`Unreadable matrix row: ${line}`);
    const row = new Map<Runtime, string>();
    for (const runtime of RUNTIMES) {
      const column = header.indexOf(runtime);
      if (column === -1) throw new Error(`The matrix has no ${runtime} column.`);
      row.set(runtime, cells[column] ?? '');
    }
    rows.set(subpath, row);
  }
  return rows;
}

function messageOf(error: unknown): string {
  if (error instanceof AggregateError) {
    return [error.message, ...error.errors.map(messageOf)].join('; ');
  }
  return error instanceof Error ? error.message : String(error);
}

function describeCell(cell: Cell): string {
  return cell.loads ? 'loads' : `fails: ${cell.error}`;
}

/** Whether an observed cell is the documented one: `loads`, or `fails: <text the error contains>`. */
function matchesDocumented(cell: Cell, documented: string | undefined): boolean {
  if (documented === 'loads') return cell.loads;
  const expected = /^fails:\s*(.+)$/u.exec(documented ?? '')?.[1];
  return expected !== undefined && !cell.loads && cell.error.includes(expected);
}

async function loadOnBun(specifier: string): Promise<Cell> {
  try {
    await import(specifier);
    return { loads: true };
  } catch (error) {
    return { loads: false, error: messageOf(error) };
  }
}

/** The source of an entry that imports one specifier and reports what happened, for Node or workerd. */
function probeSource(specifier: string, report: string): string {
  return [
    'async function probe() {',
    '  try {',
    `    await import(${JSON.stringify(specifier)});`,
    '    return { loads: true };',
    '  } catch (error) {',
    '    return { loads: false, error: error instanceof Error ? error.message : String(error) };',
    '  }',
    '}',
    report,
  ].join('\n');
}

async function loadOnNode(specifier: string, directory: string, name: string): Promise<Cell> {
  const outputPath = join(directory, `${name}.json`);
  const entry = join(directory, `${name}-node.ts`);
  writeFileSync(
    entry,
    [
      "import { writeFileSync } from 'node:fs';",
      "import test from 'node:test';",
      probeSource(
        specifier,
        `test('probe', async () => { writeFileSync(${JSON.stringify(outputPath)}, JSON.stringify(await probe())); });`,
      ),
    ].join('\n'),
  );
  try {
    const result = await runNodeTests([entry], { bundle: true });
    if (result.exitCode !== 0) throw new Error(`${result.stdout}\n${result.stderr}`.trim());
    return JSON.parse(readFileSync(outputPath, 'utf8')) as Cell;
  } catch (error) {
    // A failure to bundle or start the probe is the specifier failing to load on Node.
    return { loads: false, error: messageOf(error) };
  }
}

async function loadInWorkerd(specifier: string, directory: string, name: string): Promise<Cell> {
  const entry = join(directory, `${name}-worker.ts`);
  writeFileSync(
    entry,
    probeSource(specifier, 'export default { fetch: async () => Response.json(await probe()) };'),
  );
  try {
    return await withWorker({ entry }, async ({ dispatchFetch }) => {
      const response = await dispatchFetch('https://matrix.test/');
      return (await response.json()) as Cell;
    });
  } catch (error) {
    // A failure to bundle or start the Worker is the specifier failing to load in workerd.
    return { loads: false, error: messageOf(error) };
  }
}

const subpaths = exportedSubpaths();
const documented = documentedMatrix();

// The probe entries sit under the working directory: Node resolves the external packages from there
// and Miniflare resolves a Worker entry against it (`testing/workerd/README.md`).
const directory = mkdtempSync(join(process.cwd(), '.corvidae-runtime-matrix-'));
const observed = new Map<string, Record<Runtime, Cell>>();
try {
  mkdirSync(directory, { recursive: true });
  const cells = await Promise.all(
    subpaths.map(async (subpath, index) => {
      const specifier = specifierOf(subpath);
      const [bun, node, workerd] = await Promise.all([
        loadOnBun(specifier),
        loadOnNode(specifier, directory, `entry-${index}`),
        loadInWorkerd(specifier, directory, `entry-${index}`),
      ]);
      return [subpath, { Bun: bun, Node: node, workerd }] as const;
    }),
  );
  for (const [subpath, row] of cells) observed.set(subpath, row);
} finally {
  rmSync(directory, { recursive: true, force: true });
}

describe('the Weft runtime matrix', () => {
  test('the operating contract has a row for every exported subpath and none for a removed one', () => {
    expect({
      undocumented: subpaths.filter((subpath) => !documented.has(subpath)),
      removed: [...documented.keys()].filter((subpath) => !subpaths.includes(subpath)),
    }).toEqual({ undocumented: [], removed: [] });
  });

  for (const subpath of subpaths) {
    for (const runtime of RUNTIMES) {
      test(`${subpath} on ${runtime} is as the operating contract documents`, () => {
        const cell = observed.get(subpath)?.[runtime];
        if (cell === undefined) throw new Error(`No observation for ${subpath} on ${runtime}.`);
        const expected = documented.get(subpath)?.get(runtime);
        expect(
          matchesDocumented(cell, expected),
          `${subpath} on ${runtime}: observed "${describeCell(cell)}", documented "${expected}"`,
        ).toBe(true);
      });
    }
  }
});
