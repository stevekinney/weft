import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { describe, expect, test } from 'bun:test';

/**
 * Every relative link in the package README and in `documentation/` resolves to a file or
 * directory (COR-3055). Resolve public Weft source links against this checkout too. Other URLs and in-page anchors are ignored. A fragment on a
 * file link is not checked against the file's headings.
 */

const packageDirectory = join(import.meta.dir, '..');
const publicPackage = 'https://github.com/stevekinney/corvidae/blob/main/packages/weft/';

function markdownFiles(): string[] {
  const documents = readdirSync(join(packageDirectory, 'documentation'), {
    recursive: true,
    encoding: 'utf8',
  })
    .filter((path) => path.endsWith('.md'))
    .map((path) => join(packageDirectory, 'documentation', path));
  return [join(packageDirectory, 'README.md'), ...documents];
}

/**
 * The relative target of every inline `](target)` link and every reference definition
 * (`[label]: target`) in a Markdown source, outside fenced code blocks.
 */
function relativeTargets(markdown: string, directory: string): string[] {
  const source = markdown.replace(/^(```|~~~)[\s\S]*?^\1/gmu, '');
  const inline = [...source.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu)];
  const definitions = [...source.matchAll(/^ {0,3}\[[^\]]+\]:[ \t]*<?([^\s>]+)>?/gmu)];
  return [...inline, ...definitions]
    .map((match) => match[1] ?? '')
    .map((target) => {
      if (!target.startsWith(publicPackage)) return target;
      return relative(directory, join(packageDirectory, target.slice(publicPackage.length)));
    })
    .filter((target) => !/^([a-z][a-z0-9+.-]*:|#)/iu.test(target));
}

function relativeLinks(file: string): string[] {
  return relativeTargets(readFileSync(file, 'utf8'), dirname(file));
}

/** The targets in a source that do not resolve against a directory. */
function unresolved(directory: string, markdown: string): string[] {
  return relativeTargets(markdown, directory).filter((target) => {
    const path = decodeURIComponent(target.split('#')[0] ?? '');
    return path !== '' && !existsSync(resolve(directory, path));
  });
}

describe('package documentation links', () => {
  test('every relative link in the README and documentation resolves', () => {
    const broken: string[] = [];
    for (const file of markdownFiles()) {
      for (const target of unresolved(dirname(file), readFileSync(file, 'utf8'))) {
        broken.push(`${relative(packageDirectory, file)}: ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });

  test('reads reference-style definitions, so a broken one fails', () => {
    const source = [
      'See [the suite][suite] and [a missing file][gone] and [inline](./missing-inline.md).',
      '',
      '[suite]: ./documentation-links.test.ts',
      '[gone]: ./no-such-file.md#anchor',
      '[web]: https://example.com/x',
      '',
    ].join('\n');
    expect(unresolved(import.meta.dir, source)).toEqual([
      './missing-inline.md',
      './no-such-file.md#anchor',
    ]);
  });

  test('checks public package links from the README and nested guides against the checkout', () => {
    const source = `[existing](${publicPackage}README.md) and [missing](${publicPackage}documentation/absent.md#details)`;
    expect(unresolved(packageDirectory, source)).toEqual(['documentation/absent.md#details']);
    expect(unresolved(import.meta.dir, source)).toEqual(['../documentation/absent.md#details']);
  });

  test('resolves the reference-style definitions the documentation uses', () => {
    const crashRecovery = join(packageDirectory, 'documentation/reference/crash-recovery.md');
    expect(relativeLinks(crashRecovery)).toContain(
      '../../../../testing/weft-cloudflare/src/weft-durable-object.workerd-suite.ts',
    );
  });

  test('the README links the supported configurations, crash recovery and shared-store ownership', () => {
    const targets = relativeLinks(join(packageDirectory, 'README.md'));
    expect(targets).toContain(
      'documentation/reference/operating-contract.md#supported-configurations',
    );
    expect(targets).toContain('documentation/reference/crash-recovery.md');
    expect(targets).toContain('documentation/guides/shared-store-ownership.md');
  });
});
