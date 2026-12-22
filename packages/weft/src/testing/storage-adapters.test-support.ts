import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const packageDirectory = join(import.meta.dir, '../..');

/** A directory of the source this repository publishes: tests, fixtures and test support excluded. */
function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts') && !path.endsWith('.d.ts'))
    .filter((path) => !/(^|\/)(test|tests|__tests__|__fixtures__|testing)\//u.test(path))
    .filter((path) => !/\.(test|test-support|integration|workerd-suite)\.ts$|fixture/u.test(path))
    .map((path) => join(directory, path));
}

/**
 * Every exported storage class in Weft and the storage packages whose `capabilities()` can report
 * `conditionalBatch`: the class declares the capability with a value other than `false`, or
 * extends a class that does. A class another one extends is a base, and its subclasses are listed
 * instead; a wrapper that forwards its inner store's capabilities declares no value of its own.
 */
export function conditionalBatchAdapters(): string[] {
  const packagesDirectory = join(packageDirectory, '..');
  const directories = [
    join(packageDirectory, 'src'),
    ...readdirSync(packagesDirectory)
      .filter((name) => name === 'storage' || name.startsWith('storage-'))
      .map((name) => join(packagesDirectory, name, 'src')),
  ];
  const declaring = new Set<string>();
  const parents = new Map<string, string>();
  for (const file of directories.flatMap(sourceFiles)) {
    const source = readFileSync(file, 'utf8');
    const declarations = [...source.matchAll(/^export class (\w+)(?: extends (\w+))?/gmu)];
    declarations.forEach((declaration, index) => {
      const [, name, parent] = declaration;
      if (name === undefined) return;
      if (parent !== undefined) parents.set(name, parent);
      const body = source.slice(declaration.index, declarations[index + 1]?.index ?? source.length);
      if (/^\s*conditionalBatch: (?!false\b)/mu.test(body)) declaring.add(name);
    });
  }
  const reports = (name: string): boolean => {
    const parent = parents.get(name);
    return declaring.has(name) || (parent !== undefined && reports(parent));
  };
  const candidates = [...new Set([...declaring, ...parents.keys()])].filter(reports);
  const bases = new Set(candidates.flatMap((name) => parents.get(name) ?? []));
  return candidates.filter((name) => !bases.has(name));
}
