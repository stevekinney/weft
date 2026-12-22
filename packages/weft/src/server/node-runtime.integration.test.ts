import { join } from 'node:path';

import { runNodeTests } from '../../test-support/embedded/testing/src/node-runtime.ts';
import { expect, test } from 'bun:test';

const result = await runNodeTests([join(import.meta.dir, 'node-runtime.test-support.ts')], {
  bundle: true,
});

test('Weft Node host integration runs under Node 22+', () => {
  expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
  expect(result.failCount).toBe(0);
  expect(result.passCount).toBe(1);
});
