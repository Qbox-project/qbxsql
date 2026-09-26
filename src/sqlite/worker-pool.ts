import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';

export type SqliteWorkerOperation = 'open' | 'close' | 'query' | 'begin' | 'commit' | 'rollback' | 'backup';

export interface SqliteWorkerRequest {
  id: number;
  filename: string;
  operation: SqliteWorkerOperation;
  sql?: string;
  parameters?: readonly unknown[];
  busyTimeout?: number;
  synchronous?: 'FULL' | 'NORMAL';
  destination?: string;
}

interface WorkerResponse {
  id: number;
  result?: unknown;
  error?: { message: string; code: string; sqliteCode?: number };
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface WorkerSlot {
  worker: Worker;
  pending: Map<number, PendingRequest>;
  failed: boolean;
}

interface Waiter {
  resolve(lease: SqliteWorkerLease): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface FileQueue {
  active: Lease | null;
  waiters: Waiter[];
  closing: boolean;
  closeTask?: Promise<void>;
}

export interface SqliteWorkerLease {
  request<T = unknown>(operation: SqliteWorkerOperation, payload?: Omit<Partial<SqliteWorkerRequest>, 'id' | 'filename' | 'operation'>): Promise<T>;
  release(): void;
  destroy(): void;
}

function poolError(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function defaultWorkerPath(): string {
  const root = typeof GetResourcePath === 'function' && typeof GetCurrentResourceName === 'function'
    ? GetResourcePath(GetCurrentResourceName())
    : process.cwd();
  return resolve(root, 'dist', 'sqlite-worker.cjs');
}

/** A bounded set of threads; each file has stable affinity and one exclusive lease. */
export class SqliteWorkerPool {
  private readonly size: number;
  private readonly workerPath: string;
  private readonly requestTimeout: number;
  private readonly workers = new Map<number, WorkerSlot>();
  private readonly stopping = new Map<number, Promise<void>>();
  private readonly files = new Map<string, FileQueue>();
  private readonly fatalListeners = new Map<string, Set<(error: Error) => void>>();
  private nextId = 0;
  private closed = false;
  private closeTask: Promise<void> | null = null;

  public constructor(options: { size: number; workerPath?: string; requestTimeout?: number }) {
    if (!Number.isSafeInteger(options.size) || options.size < 1 || options.size > 32) {
      throw new RangeError('SQLite worker pool size must be between 1 and 32.');
    }
    this.size = options.size;
    this.workerPath = options.workerPath ?? defaultWorkerPath();
    this.requestTimeout = options.requestTimeout ?? 30_000;
    if (!Number.isSafeInteger(this.requestTimeout) || this.requestTimeout < 1) {
      throw new RangeError('SQLite worker request timeout must be a positive integer.');
    }
  }

  public onFatalError(filename: string, listener: (error: Error) => void): () => void {
    const key = this.fileKey(filename);
    let listeners = this.fatalListeners.get(key);
    if (!listeners) this.fatalListeners.set(key, listeners = new Set());
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.fatalListeners.delete(key);
    };
  }

  public acquire(filename: string, options: { timeout?: number; queueLimit?: number } = {}): Promise<SqliteWorkerLease> {
    if (this.closed) return Promise.reject(poolError('SQLite worker pool is closing.', 'QBXSQL_CLOSING'));
    const key = this.fileKey(filename);
    let queue = this.files.get(key);
    if (!queue) this.files.set(key, queue = { active: null, waiters: [], closing: false });
    if (queue.closing) return Promise.reject(poolError('SQLite file is closing.', 'QBXSQL_CLOSING'));
    if (!queue.active) {
      const lease = new Lease(this, key);
      queue.active = lease;
      return Promise.resolve(lease);
    }
    if (queue.waiters.length >= (options.queueLimit ?? 1_000)) {
      return Promise.reject(poolError('SQLite connection queue is full.', 'QBXSQL_CONNECTION_QUEUE_FULL'));
    }
    return new Promise((resolveLease, reject) => {
      const waiter: Waiter = {
        resolve: resolveLease,
        reject,
        timer: setTimeout(() => {
          const index = queue.waiters.indexOf(waiter);
          if (index !== -1) queue.waiters.splice(index, 1);
          reject(poolError('Timed out waiting for the SQLite connection lease.', 'QBXSQL_CONNECTION_WAIT_TIMEOUT'));
        }, options.timeout ?? this.requestTimeout),
      };
      queue.waiters.push(waiter);
    });
  }

  public getStatus(filename: string): { acquired: number; queued: number } {
    const queue = this.files.get(this.fileKey(filename));
    return { acquired: queue?.active ? 1 : 0, queued: queue?.waiters.length ?? 0 };
  }

  public close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    this.closed = true;
    this.closeTask = this.closeAll();
    return this.closeTask;
  }

  /** Stop one resource immediately, then drain native work and rollback before closing its handle. */
  public closeFile(filename: string): Promise<void> {
    const key = this.fileKey(filename);
    let queue = this.files.get(key);
    if (!queue) this.files.set(key, queue = { active: null, waiters: [], closing: false });
    if (queue.closeTask) return queue.closeTask;
    queue.closing = true;
    for (const waiter of queue.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(poolError('SQLite file is closing.', 'QBXSQL_CLOSING'));
    }
    const active = queue.active;
    active?.destroy();
    const task = (async () => {
      await active?.drained;
      const index = this.workerIndex(key);
      await this.stopping.get(index);
      // Do not resurrect a failed worker solely to close an already-lost handle.
      if (this.workers.has(index)) await this.dispatch(key, 'close');
    })().finally(() => {
      if (this.files.get(key) === queue) this.files.delete(key);
    });
    queue.closeTask = task;
    return task;
  }

  private async closeAll(): Promise<void> {
    const draining: Promise<void>[] = [];
    for (const queue of this.files.values()) {
      queue.closing = true;
      for (const waiter of queue.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(poolError('SQLite worker pool is closing.', 'QBXSQL_CLOSING'));
      }
      if (queue.active) {
        const active = queue.active;
        active.destroy();
        draining.push(active.drained);
      }
    }
    await Promise.allSettled(draining);
    for (const [index, slot] of this.workers) {
      this.failWorker(index, slot, poolError('SQLite worker pool is closing.', 'QBXSQL_CLOSING'));
    }
    await Promise.allSettled([...this.stopping.values()]);
    this.files.clear();
    this.fatalListeners.clear();
  }

  /** Internal lease transport; requests are never retried after being dispatched. */
  public async dispatch<T>(filename: string, operation: SqliteWorkerOperation,
    payload: Omit<Partial<SqliteWorkerRequest>, 'id' | 'filename' | 'operation'> = {}): Promise<T> {
    const index = this.workerIndex(filename);
    const slot = await this.getWorker(index);
    const id = ++this.nextId;
    return new Promise<T>((resolveResult, reject) => {
      const timer = setTimeout(() => {
        this.failWorker(index, slot, poolError(
          `SQLite worker request timed out after ${this.requestTimeout}ms; the operation was not replayed.`,
          'QBXSQL_SQLITE_WORKER_TIMEOUT',
        ));
      }, this.requestTimeout);
      slot.pending.set(id, { resolve: (value) => resolveResult(value as T), reject, timer });
      try {
        slot.worker.postMessage({ id, filename, operation, ...payload } satisfies SqliteWorkerRequest);
      } catch (error) {
        this.failWorker(index, slot, poolError(
          `Could not send a SQLite worker request: ${error instanceof Error ? error.message : String(error)}`,
          'QBXSQL_SQLITE_WORKER_FAILED',
        ));
      }
    });
  }

  /** Called only once cleanup for the old lease has completed. */
  public release(filename: string, lease: Lease): void {
    const queue = this.files.get(filename);
    if (!queue || queue.active !== lease) return;
    queue.active = null;
    const waiter = queue.waiters.shift();
    if (!waiter) return;
    clearTimeout(waiter.timer);
    const next = new Lease(this, filename);
    queue.active = next;
    waiter.resolve(next);
  }

  public quarantine(filename: string, error: unknown): void {
    const index = this.workerIndex(filename);
    const slot = this.workers.get(index);
    if (slot) this.failWorker(index, slot, poolError(
      `SQLite transaction cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      'QBXSQL_SQLITE_WORKER_FAILED',
    ));
  }

  private fileKey(filename: string): string {
    const absolute = resolve(filename);
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  }

  private workerIndex(filename: string): number {
    let hash = 0x811c9dc5;
    for (const char of filename) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
    return (hash >>> 0) % this.size;
  }

  private async getWorker(index: number): Promise<WorkerSlot> {
    await this.stopping.get(index);
    const existing = this.workers.get(index);
    if (existing) return existing;
    if (this.closed) throw poolError('SQLite worker pool is closing.', 'QBXSQL_CLOSING');
    let worker: Worker;
    try {
      worker = new Worker(this.workerPath);
    } catch (error) {
      throw poolError(
        `Cannot start the SQLite worker. FXServer requires add_unsafe_worker_permission "qbxsql". ${error instanceof Error ? error.message : String(error)}`,
        'QBXSQL_SQLITE_WORKER_FAILED',
      );
    }
    const slot: WorkerSlot = { worker, pending: new Map(), failed: false };
    this.workers.set(index, slot);
    worker.on('message', (message: WorkerResponse) => {
      const pending = slot.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      slot.pending.delete(message.id);
      if (message.error) {
        pending.reject(Object.assign(new Error(message.error.message), message.error));
      } else {
        pending.resolve(message.result);
      }
    });
    worker.on('error', (error) => this.failWorker(index, slot, poolError(
      `SQLite worker failed: ${error.message}`,
      'QBXSQL_SQLITE_WORKER_FAILED',
    )));
    worker.on('exit', (code) => {
      if (!slot.failed) this.failWorker(index, slot, poolError(
        `SQLite worker exited unexpectedly (${code}). Pending operations were not replayed.`,
        'QBXSQL_SQLITE_WORKER_FAILED',
      ));
    });
    return slot;
  }

  private failWorker(index: number, slot: WorkerSlot, error: Error): void {
    if (slot.failed) return;
    slot.failed = true;
    if (this.workers.get(index) === slot) this.workers.delete(index);
    for (const pending of slot.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    slot.pending.clear();
    const stopping = slot.worker.terminate().then(() => undefined).catch(() => {}).finally(() => {
      if (this.stopping.get(index) === stopping) this.stopping.delete(index);
    });
    this.stopping.set(index, stopping);
    for (const [filename, listeners] of this.fatalListeners) {
      if (this.workerIndex(filename) !== index) continue;
      for (const listener of listeners) {
        try { listener(error); } catch { /* A listener must not strand queued leases. */ }
      }
    }
  }
}

class Lease implements SqliteWorkerLease {
  private closed = false;
  private transaction = false;
  private readonly pending = new Set<Promise<unknown>>();
  private finishTask: Promise<void> | null = null;
  private resolveDrained!: () => void;
  public readonly drained = new Promise<void>((resolveDrain) => { this.resolveDrained = resolveDrain; });

  public constructor(private readonly pool: SqliteWorkerPool, private readonly filename: string) {}

  public request<T>(operation: SqliteWorkerOperation,
    payload?: Omit<Partial<SqliteWorkerRequest>, 'id' | 'filename' | 'operation'>): Promise<T> {
    if (this.closed) return Promise.reject(poolError('SQLite connection lease has closed.', 'QBXSQL_SQLITE_LEASE_CLOSED'));
    if (operation === 'begin') this.transaction = true;
    const pending = this.pool.dispatch<T>(this.filename, operation, payload).then((result) => {
      if (operation === 'commit' || operation === 'rollback') this.transaction = false;
      return result;
    }, (error: unknown) => {
      // A terminated worker owns no reusable transaction. Starting another
      // worker to roll its old transaction back would race reconnection.
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && code.startsWith('QBXSQL_SQLITE_WORKER_')) this.transaction = false;
      throw error;
    });
    this.pending.add(pending);
    void pending.then(() => this.pending.delete(pending), () => this.pending.delete(pending));
    return pending;
  }

  public release(): void { this.finish(); }
  public destroy(): void { this.finish(); }

  private finish(): void {
    if (this.finishTask) return;
    this.closed = true;
    this.finishTask = (async () => {
      await Promise.allSettled([...this.pending]);
      if (this.transaction) {
        try {
          await this.pool.dispatch(this.filename, 'rollback');
        } catch (error) {
          this.pool.quarantine(this.filename, error);
        }
      }
    })().finally(() => {
      this.pool.release(this.filename, this);
      this.resolveDrained();
    });
  }
}
