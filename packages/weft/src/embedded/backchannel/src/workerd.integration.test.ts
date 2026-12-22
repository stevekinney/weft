import { runSuiteInWorkerd, withWorker } from '@lostgradient/workerd-testing';
import { test } from 'bun:test';

import { runRuntimeSmoke } from './runtime-smoke.ts';

const entry = new URL('./workerd-fixture.test-support.ts', import.meta.url).pathname;

await runSuiteInWorkerd({
  suite: new URL('./workerd.workerd-suite.ts', import.meta.url).pathname,
});

test('serves JSON-RPC over HTTP and a Worker WebSocketPair', async () => {
  await withWorker({ entry }, async ({ dispatchFetch }) => {
    await runRuntimeSmoke(
      new URL('https://smoke.test'),
      async (url, request) => {
        const upgrade = await dispatchFetch(url.toString(), {
          headers: { upgrade: 'websocket' },
        });
        const socket = upgrade.webSocket;
        if (upgrade.status !== 101 || socket === null)
          throw new Error('Worker WebSocket upgrade failed');
        socket.accept();
        try {
          const reply = new Promise<string>((resolve, reject) => {
            socket.addEventListener(
              'message',
              (event) => {
                if (typeof event.data !== 'string') {
                  reject(new Error('Worker WebSocket returned a non-text frame'));
                  return;
                }
                resolve(event.data);
              },
              { once: true },
            );
            socket.addEventListener('error', () => reject(new Error('Worker WebSocket failed')), {
              once: true,
            });
          });
          socket.send(request);
          return await reply;
        } finally {
          socket.close();
        }
      },
      (input, init) => dispatchFetch(input.toString(), init),
    );
  });
});
