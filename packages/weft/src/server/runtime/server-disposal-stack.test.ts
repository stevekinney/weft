import { describe, expect, it } from 'bun:test';

import { rejectionOf } from '../../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { ServerDisposalStack } from './server-disposal-stack.ts';

describe('server shutdown', () => {
  it('stops the listener even when a worker rejects and shares the rejection across callers', async () => {
    const stack = new ServerDisposalStack();
    const calls: string[] = [];
    const failure = new Error('worker shutdown failed');
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    stack.defer(() => {
      calls.push('stop listener');
    });
    stack.defer(async () => {
      calls.push('release session');
    });
    stack.defer(async () => {
      calls.push('shutdown worker');
      started.resolve();
      await release.promise;
      throw failure;
    });
    const first = stack.dispose();
    await started.promise;
    const concurrent = stack.dispose();
    release.resolve();
    expect(concurrent).toBe(first);
    expect(await rejectionOf(first)).toBe(failure);
    expect(stack.dispose()).toBe(first);
    expect(calls).toEqual(['shutdown worker', 'release session', 'stop listener']);
  });

  it('preserves every error in disposal order while draining the remaining callbacks', async () => {
    const stack = new ServerDisposalStack();
    const first = new Error('worker shutdown failed');
    const second = new Error('session cleanup failed');
    let stopped = false;
    stack.defer(() => {
      stopped = true;
    });
    stack.defer(async () => {
      throw second;
    });
    stack.defer(() => {
      throw first;
    });
    const error = await rejectionOf(stack.dispose());
    expect(stopped).toBe(true);
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) throw error;
    expect(error.errors).toEqual([first, second]);
  });

  it('completes nested shutdown without waiting on the callback that requested it', async () => {
    const stack = new ServerDisposalStack();
    const calls: string[] = [];
    stack.defer(() => {
      calls.push('stop listener');
    });
    stack.defer(() => stack.dispose());
    stack.defer(async () => {
      calls.push('nested disposal');
      await stack.dispose();
      calls.push('returned');
    });
    await stack.dispose();
    expect(calls).toEqual(['nested disposal', 'returned', 'stop listener']);
  });

  it('refuses new callbacks as soon as shutdown starts', async () => {
    const stack = new ServerDisposalStack();
    const disposing = stack.dispose();
    expect(() => stack.defer(() => undefined)).toThrow(ReferenceError);
    await disposing;
    expect(() => stack.defer(() => undefined)).toThrow(ReferenceError);
  });
});
