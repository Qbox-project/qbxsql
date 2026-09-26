import { basename } from 'node:path';
import type { QbxSqlConfig } from '../config.js';
import { normalizeSqliteParameters } from '../core/sqlite-parameters.js';
import type {
  DatabaseConnection, DatabaseDriver, DriverResult, PoolStatus, SqlParameter, SqlParameters,
} from '../core/types.js';
import { SqliteWorkerPool, type SqliteWorkerLease } from '../sqlite/worker-pool.js';

export interface SqliteDriverOptions {
  filename: string;
  workerPool: SqliteWorkerPool;
  busyTimeout: number;
  synchronous: 'FULL' | 'NORMAL';
}

export function isFatalSqliteError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && (code.startsWith('QBXSQL_SQLITE_WORKER_') ||
    ['QBXSQL_SQLITE_NOT_OPEN', 'SQLITE_IOERR', 'SQLITE_CORRUPT', 'SQLITE_NOTADB'].includes(code));
}

class SqliteConnection implements DatabaseConnection {
  private closed = false;

  public constructor(private readonly driver: SqliteDriver, private readonly lease: SqliteWorkerLease) {}

  public query(sql: string, parameters: readonly unknown[] = []): Promise<DriverResult> {
    return this.run(() => this.lease.request<DriverResult>('query', { sql, parameters }));
  }

  public execute(sql: string, parameters: readonly unknown[] = []): Promise<DriverResult> {
    return this.query(sql, parameters);
  }

  public beginTransaction(): Promise<void> {
    return this.run(() => this.lease.request<void>('begin'));
  }

  public commit(): Promise<void> {
    return this.run(() => this.lease.request<void>('commit'));
  }

  public rollback(): Promise<void> {
    return this.run(() => this.lease.request<void>('rollback'));
  }

  public release(): void {
    if (this.closed) return;
    this.closed = true;
    this.lease.release();
  }

  public destroy(): void {
    if (this.closed) return;
    this.closed = true;
    // The pool quarantines this lease until pending work and rollback finish.
    this.lease.destroy();
  }

  private async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) throw Object.assign(new Error('SQLite connection lease has closed.'), { code: 'QBXSQL_SQLITE_LEASE_CLOSED' });
    this.driver.requireReady();
    return this.driver.guard(operation());
  }
}

export class SqliteDriver implements DatabaseDriver {
  public readonly dialect = 'sqlite' as const;
  public readonly namedPlaceholders = false;
  public readonly isFatalError = isFatalSqliteError;
  public readonly databaseName: string;
  public serverVersion: string | null = null;
  public ready = false;
  private closing = false;
  private connectTask: Promise<void> | null = null;
  private closeTask: Promise<void> | null = null;
  private fatalErrorListener: ((error: unknown) => void) | null = null;
  private unsubscribeFatal: (() => void) | null = null;

  public constructor(private readonly config: QbxSqlConfig, private readonly options: SqliteDriverOptions) {
    this.databaseName = basename(options.filename);
  }

  public normalizeParameters(sql: string, parameters?: SqlParameters): [string, SqlParameter[]] {
    return normalizeSqliteParameters(sql, parameters);
  }

  public async connect(): Promise<void> {
    await this.closeTask;
    if (this.ready) return;
    if (this.connectTask) return this.connectTask;
    this.unsubscribeFatal ??= this.options.workerPool.onFatalError(this.options.filename, (error) => {
      this.reportFatal(error);
    });
    const task = this.open();
    this.connectTask = task;
    try { await task; } finally { if (this.connectTask === task) this.connectTask = null; }
  }

  private async open(): Promise<void> {
    const lease = await this.lease();
    try {
      const result = await lease.request<{ version: string }>('open', {
        busyTimeout: this.options.busyTimeout,
        synchronous: this.options.synchronous,
      });
      this.serverVersion = result.version;
      this.ready = !this.closing;
    } finally {
      lease.release();
    }
  }

  public close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    this.closing = true;
    this.ready = false;
    const task = this.closeFile();
    this.closeTask = task;
    void task.then(
      () => { if (this.closeTask === task) { this.closeTask = null; this.closing = false; } },
      () => { if (this.closeTask === task) { this.closeTask = null; this.closing = false; } },
    );
    return task;
  }

  private async closeFile(): Promise<void> {
    await this.connectTask?.catch(() => {});
    this.ready = false;
    this.unsubscribeFatal?.();
    this.unsubscribeFatal = null;
    // This also invalidates leases belonging to a failed worker; the pool
    // never creates a replacement solely to close a file.
    await this.options.workerPool.closeFile(this.options.filename);
  }

  public async query(sql: string, parameters: readonly unknown[] = []): Promise<DriverResult> {
    const connection = await this.acquire();
    try { return await connection.query(sql, parameters); } finally { connection.release(); }
  }

  public execute(sql: string, parameters: readonly unknown[] = []): Promise<DriverResult> {
    return this.query(sql, parameters);
  }

  public async acquire(): Promise<DatabaseConnection> {
    this.requireReady();
    const lease = await this.lease();
    try { this.requireReady(); } catch (error) { lease.release(); throw error; }
    return new SqliteConnection(this, lease);
  }

  public acquireSchemaConnection(): Promise<DatabaseConnection> {
    // Schema operations must use this same lease for all introspection/DDL/journaling.
    return this.acquire();
  }

  public async healthCheck(): Promise<void> { await this.query('SELECT 1'); }

  public async backup(destination: string): Promise<void> {
    this.requireReady();
    const lease = await this.lease();
    try {
      this.requireReady();
      await this.guard(lease.request('backup', { destination }));
    } finally {
      lease.release();
    }
  }

  public getPoolStatus(): PoolStatus {
    const { acquired, queued } = this.options.workerPool.getStatus(this.options.filename);
    return { total: this.ready ? 1 : 0, free: this.ready && !acquired ? 1 : 0, acquired, queued };
  }

  public onFatalError(listener: (error: unknown) => void): void { this.fatalErrorListener = listener; }

  public requireReady(): void {
    if (this.closing) throw Object.assign(new Error('SQLite file is closing.'), { code: 'QBXSQL_CLOSING' });
    if (!this.ready) throw Object.assign(new Error('SQLite file is not connected.'), { code: 'QBXSQL_SQLITE_NOT_OPEN' });
  }

  public async guard<T>(operation: Promise<T>): Promise<T> {
    try { return await operation; } catch (error) {
      if (isFatalSqliteError(error)) this.reportFatal(error);
      throw error;
    }
  }

  private lease(): Promise<SqliteWorkerLease> {
    return this.options.workerPool.acquire(this.options.filename, {
      timeout: this.config.connectionWaitTimeout,
      queueLimit: this.config.connectionQueueLimit,
    });
  }

  private reportFatal(error: unknown): void {
    const wasReady = this.ready;
    this.ready = false;
    if (wasReady) this.fatalErrorListener?.(error);
  }
}
