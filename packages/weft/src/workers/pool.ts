/**
 * Construction options for {@link WorkerPool}.
 *
 * `concurrency` sets the maximum number of Worker instances created; once this
 * limit is reached, `acquire()` calls queue until a worker is released.
 * `workerUrl` is the script URL passed to the supplied factory. Set `smol: true` on
 * Bun to request a reduced-heap worker.
 *
 * @example
 * ```ts
 * import { WorkerPool, type WorkerPoolOptions } from '@lostgradient/weft';
 * import { bunWorkerFactory } from '@lostgradient/weft/bun';
 *
 * const options: WorkerPoolOptions = {
 *   concurrency: 4,
 *   workerUrl: new URL('./activity-worker.ts', import.meta.url),
 *   createWorker: bunWorkerFactory,
 *   smol: false,
 * };
 * using pool = new WorkerPool(options);
 * void pool;
 * ```
 */
/** The Web Worker surface consumed by Weft's portable worker plumbing. */
export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void | Promise<number>;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void;
}

export type CreateWorker = (
  url: string | URL,
  options?: WorkerOptions & { smol?: boolean },
) => WorkerLike;

/** Worker pool capacity and host-provided worker construction. */
export interface WorkerPoolOptions {
  concurrency: number;
  workerUrl: string | URL;
  /** Host-owned worker constructor. Required so the portable root never selects a runtime. */
  createWorker: CreateWorker;
  smol?: boolean;
}

type PendingWorkerRequest = {
  resolve: (worker: WorkerLike) => void;
  reject: (error: Error) => void;
};

/**
 * Bounded pool of Web Workers with acquire/release lifecycle management.
 *
 * Workers are created lazily up to `concurrency` and reused across tasks.
 * `acquire()` returns a `Worker` immediately if one is available, creates a new
 * one if under the limit, or queues the request until a worker is released.
 * Use `[Symbol.asyncDispose]()` for a graceful shutdown that waits for
 * in-flight workers to finish, or `[Symbol.dispose]()` for immediate
 * termination.
 *
 * @example
 * ```ts
 * import { WorkerPool } from '@lostgradient/weft';
 * import { bunWorkerFactory } from '@lostgradient/weft/bun';
 *
 * await using pool = new WorkerPool({
 *   concurrency: 2,
 *   workerUrl: new URL('./worker.ts', import.meta.url),
 *   createWorker: bunWorkerFactory,
 * });
 *
 * const worker = await pool.acquire();
 * worker.postMessage({ task: 'hello' });
 * // ... wait for message event ...
 * pool.release(worker);
 * ```
 */
export class WorkerPool implements Disposable, AsyncDisposable {
  #workers: Set<WorkerLike>;
  #available: WorkerLike[];
  #queue: PendingWorkerRequest[];
  #specificWorkerQueue: Map<WorkerLike, PendingWorkerRequest[]>;
  #concurrency: number;
  #workerUrl: string | URL;
  #createWorkerFactory: CreateWorker;
  #smol: boolean;
  #disposed: boolean;
  #asyncDisposeResolve: (() => void) | null;

  constructor(options: WorkerPoolOptions) {
    this.#workers = new Set();
    this.#available = [];
    this.#queue = [];
    this.#specificWorkerQueue = new Map();
    this.#concurrency = options.concurrency;
    this.#workerUrl = options.workerUrl;
    this.#createWorkerFactory = options.createWorker;
    this.#smol = options.smol ?? false;
    this.#disposed = false;
    this.#asyncDisposeResolve = null;
  }

  /** Acquire a worker from the pool. Blocks if at capacity. */
  async acquire(): Promise<WorkerLike> {
    if (this.#disposed) {
      throw new Error('WorkerPool has been disposed');
    }

    // If there is an available worker, return it immediately.
    const available = this.#available.pop();
    if (available) {
      return available;
    }

    // If we haven't hit the concurrency limit, create a new worker.
    if (this.#workers.size < this.#concurrency) {
      const worker = this.#createWorker();
      return worker;
    }

    // Otherwise, queue the request and wait.
    return new Promise<WorkerLike>((resolve, reject) => {
      this.#queue.push({ resolve, reject });
    });
  }

  /**
   * Acquire a specific worker once it is released back to the pool.
   *
   * This is intentionally narrower than `acquire()`: it preserves worker-local
   * generator state for parked workflow execution without reserving unrelated
   * idle workers while the target worker is still busy.
   */
  async acquireSpecificWorker(worker: WorkerLike): Promise<WorkerLike> {
    if (this.#disposed) {
      throw new Error('WorkerPool has been disposed');
    }

    if (!this.#workers.has(worker)) {
      throw new Error('Worker does not belong to this WorkerPool');
    }

    const availableIndex = this.#available.indexOf(worker);
    if (availableIndex >= 0) {
      this.#available.splice(availableIndex, 1);
      return worker;
    }

    return new Promise<WorkerLike>((resolve, reject) => {
      const waiters = this.#specificWorkerQueue.get(worker) ?? [];
      waiters.push({ resolve, reject });
      this.#specificWorkerQueue.set(worker, waiters);
    });
  }

  /**
   * Remove a failed worker from the pool without returning it to the available
   * set. Pending requests for that exact worker fail; generic waiters may get
   * a replacement worker if the pool still has capacity.
   */
  discard(worker: WorkerLike): void {
    if (!this.#removeWorker(worker, new Error('Worker was discarded from this WorkerPool'))) return;
    void worker.terminate();
  }

  /** Release a worker back to the pool. */
  release(worker: WorkerLike): void {
    if (!this.#workers.has(worker)) return;
    // During graceful shutdown, accept releases so we can track when all
    // in-flight workers have been returned, then terminate.
    if (this.#disposed && !this.#asyncDisposeResolve) {
      return;
    }

    const specificPending = this.#specificWorkerQueue.get(worker);
    if (specificPending && specificPending.length > 0) {
      const pending = specificPending.shift()!;
      if (specificPending.length === 0) {
        this.#specificWorkerQueue.delete(worker);
      }
      pending.resolve(worker);
      return;
    }

    // If someone is waiting, hand the worker directly to them.
    const pending = this.#queue.shift();
    if (pending) {
      pending.resolve(worker);
      return;
    }

    // Return the worker to the available pool.
    this.#available.push(worker);

    // If we're waiting for async dispose and all workers are now available,
    // resolve the dispose promise.
    this.#checkAsyncDispose();
  }

  /** Get the number of available workers. */
  get availableCount(): number {
    return this.#available.length;
  }

  /** Get the total number of workers. */
  get totalCount(): number {
    return this.#workers.size;
  }

  /** Get the number of pending acquire requests. */
  get pendingCount(): number {
    let specificPendingCount = 0;
    for (const waiters of this.#specificWorkerQueue.values()) {
      specificPendingCount += waiters.length;
    }
    return this.#queue.length + specificPendingCount;
  }

  /** Immediate termination. */
  [Symbol.dispose](): void {
    if (this.#disposed) {
      return;
    }

    this.#disposed = true;
    this.#terminateAll();
  }

  /** Graceful: wait for in-flight, then terminate. */
  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#disposed) {
      return;
    }

    this.#disposed = true;

    this.#rejectAllWaiters(new Error('WorkerPool has been disposed'));

    // If all workers are available (none in-flight), terminate immediately.
    if (this.#available.length === this.#workers.size) {
      this.#terminateAll();
      return;
    }

    // Otherwise, wait for all in-flight workers to be released.
    return new Promise<void>((resolve) => {
      this.#asyncDisposeResolve = () => {
        this.#terminateAll();
        resolve();
      };
    });
  }

  #createWorker(): WorkerLike {
    const options: WorkerOptions & { smol?: boolean } = {};
    if (this.#smol) {
      options.smol = true;
    }
    const worker = this.#createWorkerFactory(this.#workerUrl, options);
    this.#workers.add(worker);
    worker.addEventListener('close', () => {
      this.#removeWorker(worker, new Error('Worker closed before it was released'));
    });
    return worker;
  }

  #removeWorker(worker: WorkerLike, error: Error): boolean {
    if (!this.#workers.delete(worker)) return false;
    this.#removeAvailableWorker(worker);
    this.#rejectSpecificWorkerWaiters(worker, error);
    this.#drainGenericQueue();
    this.#checkAsyncDispose();
    return true;
  }

  #terminateAll(): void {
    this.#rejectAllWaiters(new Error('WorkerPool has been disposed'));
    for (const worker of this.#workers) {
      void worker.terminate();
    }
    this.#workers.clear();
    this.#available.length = 0;
    this.#queue.length = 0;
    this.#specificWorkerQueue.clear();
  }

  #removeAvailableWorker(worker: WorkerLike): void {
    this.#available = this.#available.filter((available) => available !== worker);
  }

  #rejectSpecificWorkerWaiters(worker: WorkerLike, error: Error): void {
    const waiters = this.#specificWorkerQueue.get(worker);
    if (!waiters) {
      return;
    }

    this.#specificWorkerQueue.delete(worker);
    for (const waiter of waiters) {
      waiter.reject(error);
    }
  }

  #rejectAllWaiters(error: Error): void {
    const genericWaiters = this.#queue.splice(0);
    for (const waiter of genericWaiters) {
      waiter.reject(error);
    }

    for (const waiters of this.#specificWorkerQueue.values()) {
      for (const waiter of waiters) {
        waiter.reject(error);
      }
    }
    this.#specificWorkerQueue.clear();
  }

  #drainGenericQueue(): void {
    if (this.#disposed) {
      return;
    }

    // A generic waiter is queued only while no worker is available, and `release` hands a worker
    // to the queue before it shelves one, so the queue and the available list are never both
    // non-empty and only a free slot can satisfy a waiter here.
    while (this.#queue.length > 0) {
      if (this.#workers.size < this.#concurrency) {
        this.#queue.shift()?.resolve(this.#createWorker());
        continue;
      }

      return;
    }
  }

  #checkAsyncDispose(): void {
    if (this.#asyncDisposeResolve && this.#available.length === this.#workers.size) {
      this.#asyncDisposeResolve();
      this.#asyncDisposeResolve = null;
    }
  }
}
