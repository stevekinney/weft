import { describe, expect, it } from 'bun:test';

import { MemoryStorage } from '../../embedded/storage/src/index.ts';
import { waitUntil } from '../../../test-support/embedded/testing/src/wait-until.ts';
import { Engine } from '../engine.ts';
import { workflow, type WorkflowContext } from '../types.ts';

/**
 * Track every interval and timeout handle created until `restore()`. A handle is live from its
 * creation until it is cleared or, for a timeout, until its callback has run.
 */
function trackTimerHandles() {
  const live = new Map<unknown, string>();
  const original = {
    setInterval: globalThis.setInterval,
    setTimeout: globalThis.setTimeout,
    clearInterval: globalThis.clearInterval,
    clearTimeout: globalThis.clearTimeout,
  };

  globalThis.setInterval = ((handler: () => void, delay?: number) => {
    const handle = original.setInterval(handler, delay);
    live.set(handle, `setInterval(${delay})`);
    return handle;
  }) as unknown as typeof setInterval;
  globalThis.setTimeout = ((handler: () => void, delay?: number) => {
    const handle: unknown = original.setTimeout(() => {
      live.delete(handle);
      handler();
    }, delay);
    live.set(handle, `setTimeout(${delay})`);
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearInterval = (handle?: unknown) => {
    live.delete(handle);
    original.clearInterval(handle as never);
  };
  globalThis.clearTimeout = (handle?: unknown) => {
    live.delete(handle);
    original.clearTimeout(handle as never);
  };

  return {
    liveHandles: (): string[] => [...live.values()],
    restore(): void {
      globalThis.setInterval = original.setInterval;
      globalThis.setTimeout = original.setTimeout;
      globalThis.clearInterval = original.clearInterval;
      globalThis.clearTimeout = original.clearTimeout;
    },
  };
}

const sleeper = workflow({ name: 'sleeper' }).execute(async function* (
  ctx: WorkflowContext,
): AsyncGenerator<unknown, string, unknown> {
  yield* ctx.sleep('1m');
  return 'awake';
});

describe("backgroundTasks: 'manual' timer handles", () => {
  it('leaves no live interval or timer handle after creation and after an awaited runMaintenance()', async () => {
    const timers = trackTimerHandles();
    try {
      using storage = new MemoryStorage();
      await using engine = await Engine.create({
        storage,
        backgroundTasks: 'manual',
        workflows: { sleeper },
        retention: { completed: '1d' },
        alerts: { rules: [{ metric: 'workflow.failure_rate', threshold: 1, action: 'log' }] },
      });
      expect(timers.liveHandles()).toEqual([]);

      const handle = await engine.start('sleeper', undefined);
      // The run reaches its sleep on its own schedule, so drive maintenance until it has woken it.
      await waitUntil(
        async () => {
          await engine.runMaintenance(Date.now() + 60_000);
          const state = await engine.get(handle.id);
          return state?.status === 'completed';
        },
        { message: 'the sleeper to wake through an awaited runMaintenance()' },
      );

      expect(await handle.result()).toBe('awake');
      expect(timers.liveHandles()).toEqual([]);
    } finally {
      timers.restore();
    }
  });

  it('leaves no live handle while nextDueAt() reports a parked run and a retention deadline', async () => {
    const timers = trackTimerHandles();
    try {
      using storage = new MemoryStorage();
      await using engine = await Engine.create({
        storage,
        backgroundTasks: 'manual',
        workflows: { sleeper },
        retention: { completed: '1d' },
      });
      expect(await engine.nextDueAt()).toBeUndefined();

      const handle = await engine.start('sleeper', undefined);
      const parkedUntil = Date.now() + 60_000;
      await waitUntil(async () => {
        const dueAt = await engine.nextDueAt();
        return dueAt !== undefined && dueAt >= parkedUntil - 1_000;
      });
      expect(timers.liveHandles()).toEqual([]);

      await engine.runMaintenance(Date.now() + 60_000);
      await handle.result();
      // The completed run now carries a retention deadline a day on, read with no timer.
      expect(await engine.nextDueAt()).toBeGreaterThan(Date.now());
      expect(timers.liveHandles()).toEqual([]);
    } finally {
      timers.restore();
    }
  });
});
