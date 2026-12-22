import { test } from 'bun:test';

import { runRuntimeSmoke } from './runtime-smoke.ts';
import { exchangeWebSocket, handler } from './workerd-fixture.test-support.ts';

test('backchannel runtime smoke', async () => {
  await runRuntimeSmoke(new URL('https://smoke.test'), exchangeWebSocket, (url, init) =>
    handler(new Request(url, init)),
  );
});
