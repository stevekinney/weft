/** Server cleanup is portable across hosts without AsyncDisposableStack. */
export class ServerDisposalStack {
  #callbacks: Array<() => void | Promise<void>> = [];
  #invoking = false;
  #disposed: Promise<void> | undefined;

  defer(callback: () => void | Promise<void>): void {
    if (this.#disposed) throw new ReferenceError('Server shutdown has already started');
    this.#callbacks.push(callback);
  }

  dispose(): Promise<void> {
    // A synchronous re-entry cannot wait for its own callback. Outside callers still join
    // the full drain, including calls made while an asynchronous cleanup is pending.
    if (this.#invoking) return Promise.resolve();
    return (this.#disposed ??= Promise.resolve().then(() => this.#drain()));
  }

  // Only the invocation itself is reentrant. A callback must not await its own shutdown
  // after yielding, when it is indistinguishable from an independent caller.
  #invoke(callback: () => void | Promise<void>): void | Promise<void> {
    this.#invoking = true;
    try {
      return callback();
    } finally {
      this.#invoking = false;
    }
  }

  async #drain(): Promise<void> {
    const failures: unknown[] = [];
    while (this.#callbacks.length > 0) {
      const callback = this.#callbacks.pop()!;
      try {
        await this.#invoke(callback);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Server shutdown failed');
  }
}
