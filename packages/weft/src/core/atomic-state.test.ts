import { describe, expect, it } from 'bun:test';

import { MemoryStorage } from '../embedded/storage/src/index.ts';
import { createCoreStorageAdapter } from '../embedded/storage/src/testing/index.ts';
import {
  rejectionOf,
  throwingRejectionOf,
} from '../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { DEFAULT_SCOPE, KEYS } from '../index.ts';
import {
  AtomicState,
  AtomicStateChangeEvent,
  AtomicStateConflictError,
  AtomicStateConflictEvent,
  AtomicStateExhaustedEvent,
  OBSERVABLE_SYMBOL,
  atomicStateDataKey,
  atomicStateVersionKey,
} from './atomic-state.ts';
import { decode, encode } from './codec.ts';

function createStorage() {
  return new MemoryStorage();
}

describe('AtomicState capability gate', () => {
  it('throws a clear diagnostic when the backend lacks conditionalBatch', async () => {
    // createCoreStorageAdapter reports capabilities().conditionalBatch === false.
    using storage = createCoreStorageAdapter();
    const state = new AtomicState<number>(storage, KEYS.stateExecution('wf-1', 'counter'), {
      initial: 0,
    });

    expect(await throwingRejectionOf(state.set(1))).toThrow(
      'Feature "AtomicState compare-and-swap" requires storage capability "conditionalBatch", but this storage backend does not provide it.',
    );
  });

  it('throws on delete() too when the backend lacks conditionalBatch', async () => {
    using storage = createCoreStorageAdapter();
    const state = new AtomicState<number>(storage, KEYS.stateExecution('wf-1', 'counter'), {
      initial: 0,
    });

    expect(await throwingRejectionOf(state.delete())).toThrow(
      'Feature "AtomicState compare-and-swap" requires storage capability "conditionalBatch", but this storage backend does not provide it.',
    );
  });
});

describe('AtomicState', () => {
  it('returns construction initial only before the slot has ever been written', async () => {
    const storage = createStorage();
    const state = new AtomicState<number>(storage, KEYS.stateExecution('wf-1', 'counter'), {
      initial: 5,
    });

    expect(await state.get()).toBe(5);

    await state.set(10);
    expect(await state.get()).toBe(10);

    await state.delete();
    expect(await state.get()).toBeUndefined();
  });

  it('commits updates through storage conditionalBatch', async () => {
    const storage = createStorage();
    const calls: Array<{ conditions: unknown[]; operations: unknown[] }> = [];
    const originalConditionalBatch = storage.conditionalBatch.bind(storage);
    storage.conditionalBatch = async (conditions, operations) => {
      calls.push({ conditions, operations });
      return originalConditionalBatch(conditions, operations);
    };
    const state = new AtomicState<number>(storage, KEYS.stateExecution('wf-1', 'counter'), {
      initial: 0,
    });

    await state.increment();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.conditions).toEqual([
      { key: atomicStateVersionKey(KEYS.stateExecution('wf-1', 'counter')), expectedValue: null },
    ]);
    expect(await state.get()).toBe(1);
  });

  it('keeps a tombstone version on delete so delete participates in CAS', async () => {
    const storage = createStorage();
    const key = KEYS.stateExecution('wf-1', 'counter');
    const state = new AtomicState<number>(storage, key, { initial: 0 });

    await state.set(1);
    await state.delete();

    expect(await storage.get(key)).toBeNull();
    const version = decode((await storage.get(atomicStateVersionKey(key)))!);
    expect(version).toBe(2);
  });

  it('retries conflicts and throws AtomicStateConflictError after exhaustion', async () => {
    const storage = createStorage();
    const key = KEYS.stateExecution('wf-1', 'counter');
    const sleepCalls: number[] = [];
    storage.conditionalBatch = async () => false;
    const state = new AtomicState<number>(storage, key, {
      initial: 0,
      maxRetries: 3,
      sleep: (milliseconds) => {
        sleepCalls.push(milliseconds);
        return Promise.resolve();
      },
    });

    expect(await throwingRejectionOf(state.increment())).toThrow(AtomicStateConflictError);
    expect(sleepCalls).toHaveLength(2);
  });

  it('reruns update against the fresh value after a conflict', async () => {
    const storage = createStorage();
    const key = KEYS.stateExecution('wf-1', 'counter');
    const originalConditionalBatch = storage.conditionalBatch.bind(storage);
    let calls = 0;
    storage.conditionalBatch = async (conditions, operations) => {
      calls += 1;
      if (calls === 1) {
        await originalConditionalBatch(
          [{ key: atomicStateVersionKey(key), expectedValue: null }],
          [
            { type: 'put', key, value: encode(5) },
            { type: 'put', key: atomicStateVersionKey(key), value: encode(1) },
          ],
        );
        return false;
      }
      return originalConditionalBatch(conditions, operations);
    };
    const state = new AtomicState<number>(storage, key, {
      initial: 0,
      sleep: async () => {},
    });
    const events: Event[] = [];
    state.addEventListener('conflict', (event) => events.push(event));
    state.addEventListener('change', (event) => events.push(event));

    expect(await state.increment()).toBe(6);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: 'conflict', attempt: 1 });
    expect(events[1]).toMatchObject({
      type: 'change',
      value: 6,
      previousValue: 5,
      version: 2,
    });
  });

  it('emits the delete change payload and preserves the tombstone after a conflict', async () => {
    const storage = createStorage();
    const key = KEYS.stateExecution('wf-1', 'counter');
    const state = new AtomicState<number>(storage, key, {
      initial: 5,
      sleep: async () => {},
    });
    await state.set(5);

    const originalConditionalBatch = storage.conditionalBatch.bind(storage);
    let calls = 0;
    storage.conditionalBatch = async (conditions, operations) => {
      calls += 1;
      if (calls === 1) {
        return false;
      }
      return originalConditionalBatch(conditions, operations);
    };
    const events: Event[] = [];
    state.addEventListener('conflict', (event) => events.push(event));
    state.addEventListener('change', (event) => events.push(event));

    await state.delete();

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: 'conflict', attempt: 1 });
    expect(events[1]).toMatchObject({
      type: 'change',
      value: undefined,
      previousValue: 5,
      version: 2,
    });
    expect(await storage.get(key)).toBeNull();
    expect(decode((await storage.get(atomicStateVersionKey(key)))!)).toBe(2);
  });

  it('reports every exhausted attempt in order', async () => {
    const storage = createStorage();
    const key = KEYS.stateExecution('wf-1', 'counter');
    storage.conditionalBatch = async () => false;
    const state = new AtomicState<number>(storage, key, {
      initial: 0,
      maxRetries: 3,
      sleep: async () => {},
    });
    const events: Event[] = [];
    state.addEventListener('conflict', (event) => events.push(event));
    state.addEventListener('exhausted', (event) => events.push(event));

    expect(await rejectionOf(state.delete())).toMatchObject({
      stateKey: key,
      attempts: 3,
      message: `AtomicState conflict: failed to update "${key}" after 3 attempts`,
    });

    expect(events.map((event) => event.type)).toEqual([
      'conflict',
      'conflict',
      'conflict',
      'exhausted',
    ]);
    expect(
      events
        .slice(0, 3)
        .map((event) => (event instanceof AtomicStateConflictEvent ? event.attempt : undefined)),
    ).toEqual([1, 2, 3]);
    expect(events[3] instanceof AtomicStateExhaustedEvent ? events[3].attempts : undefined).toBe(3);
  });

  it('supports typed convenience methods', async () => {
    const storage = createStorage();

    const counter = new AtomicState<number>(storage, KEYS.stateExecution('wf-1', 'counter'));
    expect(await counter.increment()).toBe(1);
    expect(await counter.decrement(2)).toBe(-1);

    const object = new AtomicState<{ a?: number; b?: number }>(
      storage,
      KEYS.stateExecution('wf-1', 'object'),
    );
    expect(await object.merge({ a: 1 })).toEqual({ a: 1 });
    expect(await object.merge({ b: 2 })).toEqual({ a: 1, b: 2 });

    const list = new AtomicState<string[]>(storage, KEYS.stateExecution('wf-1', 'list'));
    expect(await list.append('a')).toEqual(['a']);
    expect(await list.append('b')).toEqual(['a', 'b']);
    expect(await list.removeFirst()).toBe('a');
    expect(await list.removeLast()).toBe('b');
    expect(await list.get()).toEqual([]);
  });

  it('projects changes through EventTarget, observable, and async iterator', async () => {
    const storage = createStorage();
    const state = new AtomicState<number>(storage, KEYS.stateExecution('wf-1', 'counter'), {
      initial: 0,
    });
    const events: Event[] = [];
    const observableEvents: Event[] = [];
    state.addEventListener('change', (event) => events.push(event));
    const subscription = state[OBSERVABLE_SYMBOL]().subscribe((event) => {
      observableEvents.push(event);
    });
    const iterator = state[Symbol.asyncIterator]();
    const nextEvent = iterator.next();

    await state.increment();
    const iterated = await nextEvent;
    await iterator.return?.();
    subscription.unsubscribe();

    expect(events[0]).toBeInstanceOf(AtomicStateChangeEvent);
    expect(events[0] instanceof AtomicStateChangeEvent ? events[0].value : undefined).toBe(1);
    expect(observableEvents).toHaveLength(1);
    expect(iterated.value).toBeInstanceOf(AtomicStateChangeEvent);
  });

  it('emits conflict and exhausted events', async () => {
    const storage = createStorage();
    const key = KEYS.stateExecution('wf-1', 'counter');
    const state = new AtomicState<number>(storage, key, { initial: 0, maxRetries: 1 });
    const events: Event[] = [];
    state.addEventListener('conflict', (event) => events.push(event));
    state.addEventListener('exhausted', (event) => events.push(event));
    storage.conditionalBatch = async () => false;

    expect(await throwingRejectionOf(state.increment())).toThrow(AtomicStateConflictError);

    expect(events[0]).toBeInstanceOf(AtomicStateConflictEvent);
    expect(events[1]).toBeInstanceOf(AtomicStateExhaustedEvent);
  });
});

// Acceptance-critical invariant: workflow-owned durable state is written under
// a constant default scope prefix, never at the storage root. weft is
// single-tenant, but the scope component is kept so a future re-partition is a
// key rename, not an implicit storage rewrite. If this changes, it must be a
// deliberate, versioned storage format change — not an accident.
describe('workflow-scoped state default-scope invariant', () => {
  it('keys workflow-shared state under state:workflow-scope:<DEFAULT_SCOPE>:, never at root', () => {
    const dataKey = atomicStateDataKey({ type: 'workflow', workflowType: 'invoice' }, 'cursor');
    expect(dataKey).toBe(`state:workflow-scope:${DEFAULT_SCOPE}:invoice:cursor`);
    expect(dataKey.startsWith(`state:workflow-scope:${DEFAULT_SCOPE}:`)).toBe(true);
    // The key must carry the scope component — not collapse to a root-level
    // `state:workflow-scope:invoice:cursor` form.
    expect(dataKey).not.toBe('state:workflow-scope:invoice:cursor');
  });

  it('cannot alias a retired state:workflow:<tenantId>: key even when the tenant id equals DEFAULT_SCOPE', () => {
    // Earlier workflow-shared state was keyed `state:workflow:<tenantId>:...`.
    // A deployment whose tenant id happened to equal DEFAULT_SCOPE ('default')
    // would alias into the current global namespace if we reused the
    // `state:workflow:` prefix. The `state:workflow-scope:` segment makes that
    // structurally impossible: the current key never starts with the retired
    // prefix.
    const dataKey = atomicStateDataKey({ type: 'workflow', workflowType: 'invoice' }, 'cursor');
    const retiredKeyForTenantNamedDefault = `state:workflow:${DEFAULT_SCOPE}:invoice:cursor`;
    expect(dataKey).not.toBe(retiredKeyForTenantNamedDefault);
    expect(dataKey.startsWith('state:workflow:')).toBe(false);
  });

  it('keeps execution-scoped state owner-partitioned and distinct from workflow scope', () => {
    const executionKey = atomicStateDataKey(
      { type: 'execution', ownerWorkflowId: 'wf-1' },
      'cursor',
    );
    expect(executionKey).toBe('state:execution:wf-1:cursor');
    expect(executionKey.startsWith('state:workflow-scope:')).toBe(false);
  });
});

describe('AtomicState key and scope validation', () => {
  it('rejects a scope type the key builder does not know', () => {
    expect(() => atomicStateDataKey({ type: 'tenant' } as never, 'cursor')).toThrow(
      'Unknown atomic state scope type: {"type":"tenant"}',
    );
  });

  it('rejects an empty key and a key longer than 256 characters', () => {
    const scope = { type: 'execution', ownerWorkflowId: 'wf-1' } as const;
    expect(() => atomicStateDataKey(scope, '')).toThrow(
      'AtomicState key must be 1-256 characters long.',
    );
    expect(() => atomicStateDataKey(scope, 'k'.repeat(257))).toThrow(
      'AtomicState key must be 1-256 characters long.',
    );
    expect(atomicStateDataKey(scope, 'k'.repeat(256))).toBe(
      `state:execution:wf-1:${'k'.repeat(256)}`,
    );
  });

  it('rejects keys that would collide with object prototype members', () => {
    const scope = { type: 'workflow', workflowType: 'invoice' } as const;
    for (const reserved of ['__proto__', 'constructor', 'prototype']) {
      expect(() => atomicStateDataKey(scope, reserved)).toThrow(
        `AtomicState key "${reserved}" is reserved.`,
      );
    }
  });
});

describe('AtomicState persisted version integrity', () => {
  it('reports a corrupt persisted version instead of treating it as a number', async () => {
    const storage = createStorage();
    const dataKey = KEYS.stateExecution('wf-1', 'counter');
    await storage.put(dataKey, encode(1));
    for (const corrupt of ['not-a-number', 1.5, -1]) {
      await storage.put(atomicStateVersionKey(dataKey), encode(corrupt));
      const state = new AtomicState<number>(storage, dataKey);

      expect(await throwingRejectionOf(state.get())).toThrow(
        `AtomicState version for "${dataKey}" is corrupt.`,
      );
    }
  });
});

describe('AtomicState observable subscription', () => {
  it('delivers events to an observer object that only implements next', async () => {
    const storage = createStorage();
    const state = new AtomicState<number>(storage, KEYS.stateExecution('wf-1', 'counter'), {
      initial: 0,
    });
    const received: unknown[] = [];
    const subscription = state[OBSERVABLE_SYMBOL]().subscribe({
      next: (event) => received.push(event),
    });

    await state.increment();
    subscription.unsubscribe();
    await state.increment();

    expect(received).toHaveLength(1);
    expect(received[0]).toBeInstanceOf(AtomicStateChangeEvent);
  });

  it('tolerates an observer object with no next handler', async () => {
    const storage = createStorage();
    const state = new AtomicState<number>(storage, KEYS.stateExecution('wf-1', 'counter'), {
      initial: 0,
    });
    const subscription = state[OBSERVABLE_SYMBOL]().subscribe({});

    expect(await state.increment()).toBe(1);
    subscription.unsubscribe();
  });
});
