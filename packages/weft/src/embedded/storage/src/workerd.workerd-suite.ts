import { expect, test } from 'bun:test';

import { runRuntimeSmoke } from './runtime-smoke.ts';

test('storage runtime smoke', async () => {
  await runRuntimeSmoke();
  expect(true).toBe(true);
});
