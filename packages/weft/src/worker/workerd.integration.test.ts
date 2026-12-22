import { withWorker } from '@lostgradient/workerd-testing';
import { expect, test } from 'bun:test';

const entry = new URL('./workerd-fixture.test-support.ts', import.meta.url).pathname;

test('runs request-scoped Weft authoring and serializes an A2A card under workerd', async () => {
  await withWorker({ entry }, async ({ dispatchFetch }) => {
    const response = await dispatchFetch('https://smoke.test/');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      result: 'Hello, Worker',
      generated: 'greeting',
      remote: true,
      card: { name: 'Greeting' },
    });
  });
});
