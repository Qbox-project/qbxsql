import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { SqliteSqlConfig } from '../config.js';
import { DatabaseService, type DatabaseStatus } from '../core/database.js';
import { SqliteDriver } from '../drivers/sqlite.js';
import { SqliteSchemaManager } from '../sqlite-schema/manager.js';
import { SqliteStorage, sqliteError, validateSqliteResource, type SqliteStorageRuntime } from './storage.js';
import { SqliteWorkerPool } from './worker-pool.js';

interface Entry {
  resource: string;
  filename: string | null;
  database: DatabaseService | null;
  schemas: SqliteSchemaManager | null;
  opening: Promise<DatabaseService>;
  closing: boolean;
}

export interface SqliteRegistryOptions extends SqliteStorageRuntime {
  workerPath?: string;
  resourceState?(resource: string): string;
  onLifecycle?(resource: string, event: string, status: DatabaseStatus): void;
}

export class SqliteRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly stopped = new Set<string>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly storage: SqliteStorage;
  private readonly pool: SqliteWorkerPool;
  private closed = false;

  public constructor(private readonly config: SqliteSqlConfig, private readonly options: SqliteRegistryOptions = {
    resourcePath: (resource) => typeof GetResourcePath === 'function' ? GetResourcePath(resource) || null : null,
  }) {
    this.storage = new SqliteStorage(config.connectionString, options);
    this.pool = new SqliteWorkerPool({ size: config.workerCount, ...(options.workerPath ? { workerPath: options.workerPath } : {}) });
  }

  public async database(resource: string): Promise<DatabaseService> {
    validateSqliteResource(resource);
    if (this.closed || this.stopped.has(resource)) throw sqliteError('QBXSQL_SQLITE_CLOSING', 'SQLite database owner is stopping.');
    const state = this.options.resourceState?.(resource);
    if (state && state !== 'started' && state !== 'starting') throw sqliteError('QBXSQL_SQLITE_RESOURCE_UNAVAILABLE', 'SQLite database owner is not running.');
    const closing = this.closing.get(resource);
    if (closing) await closing;
    if (this.closed || this.stopped.has(resource)) throw sqliteError('QBXSQL_SQLITE_CLOSING', 'SQLite database owner is stopping.');
    const existing = this.entries.get(resource);
    if (existing) return existing.opening;
    if ([...this.entries.keys()].some((name) => name.toLowerCase() === resource.toLowerCase())) throw sqliteError('QBXSQL_SQLITE_RESOURCE_COLLISION', 'SQLite resource names must be unique without regard to case.');
    if (this.entries.size >= this.config.maxDatabases) throw sqliteError('QBXSQL_SQLITE_DATABASE_LIMIT', 'SQLite open database limit reached. Stop unused resources or increase qbxsql_sqlite_max_databases.');
    const entry: Entry = { resource, filename: null, database: null, schemas: null, opening: null!, closing: false };
    this.entries.set(resource, entry);
    entry.opening = this.open(entry);
    return entry.opening;
  }

  private async open(entry: Entry): Promise<DatabaseService> {
    try {
      const filename = await this.storage.prepare(entry.resource);
      if (entry.closing || this.closed) throw sqliteError('QBXSQL_SQLITE_CLOSING', 'SQLite database owner is stopping.');
      entry.filename = filename;
      const driver = new SqliteDriver(this.config, { filename, workerPool: this.pool, busyTimeout: this.config.busyTimeout, synchronous: this.config.synchronous });
      const database = new DatabaseService(driver, this.config);
      entry.database = database;
      database.onLifecycle((event, status) => this.options.onLifecycle?.(entry.resource, event, status));
      // Surface missing SQLite/worker permissions immediately on initial open.
      // DatabaseService owns recovery after a successfully established connection.
      await driver.connect();
      if (entry.closing || this.closed) throw sqliteError('QBXSQL_SQLITE_CLOSING', 'SQLite database owner is stopping.');
      const ownership = await driver.acquire();
      try {
        await ownership.beginTransaction();
        await ownership.query('CREATE TABLE IF NOT EXISTS qbxsql_sqlite_identity (id INTEGER PRIMARY KEY CHECK (id = 1), resource_name TEXT NOT NULL) STRICT');
        const identities = (await ownership.query('SELECT resource_name FROM qbxsql_sqlite_identity WHERE id = 1')).rows as { resource_name: string }[];
        if (identities.length && identities[0]!.resource_name !== entry.resource) {
          throw sqliteError('QBXSQL_SQLITE_RESOURCE_COLLISION', 'This SQLite file belongs to another resource. Resource renames require an explicit data migration.');
        }
        if (!identities.length) await ownership.query('INSERT INTO qbxsql_sqlite_identity (id, resource_name) VALUES (1, ?)', [entry.resource]);
        await ownership.commit();
      } catch (error) {
        try { await ownership.rollback(); } catch { ownership.destroy(); }
        throw error;
      } finally { ownership.release(); }
      if (entry.closing || this.closed) throw sqliteError('QBXSQL_SQLITE_CLOSING', 'SQLite database owner is stopping.');
      await database.connect();
      entry.schemas = new SqliteSchemaManager(database, { mode: this.config.schemaMode, allowBlocking: this.config.schemaAllowBlocking });
      return database;
    } catch (error) {
      await entry.database?.close().catch(() => {});
      if (this.entries.get(entry.resource) === entry) this.entries.delete(entry.resource);
      throw error;
    }
  }

  public async schema(resource: string): Promise<SqliteSchemaManager> {
    await this.database(resource);
    const manager = this.entries.get(resource)?.schemas;
    if (!manager) throw sqliteError('QBXSQL_SQLITE_CLOSING', 'SQLite database owner is stopping.');
    return manager;
  }

  public status(resource: string): (DatabaseStatus & { resource: string }) | null {
    const database = this.entries.get(resource)?.database;
    return database ? { ...database.getStatus(), resource } : null;
  }

  public statuses(): Record<string, DatabaseStatus & { resource: string }> {
    return Object.fromEntries([...this.entries.keys()].flatMap((resource) => {
      const status = this.status(resource);
      return status ? [[resource, status]] : [];
    }));
  }

  public async backup(resource: string): Promise<{ path: string }> {
    const database = await this.database(resource);
    const entry = this.entries.get(resource)!;
    // Sibling files stay within the already validated parent and are never overwritten.
    const destination = path.join(path.dirname(entry.filename!), `${path.basename(entry.filename!, '.sqlite')}.backup-${Date.now()}-${randomUUID()}.sqlite`);
    await (database.driver as SqliteDriver).backup(destination);
    return { path: destination };
  }

  public startResource(resource: string): void { this.stopped.delete(resource); }

  public async closeResource(resource: string): Promise<void> {
    this.stopped.add(resource);
    const pending = this.closing.get(resource);
    if (pending) return pending;
    const entry = this.entries.get(resource);
    if (!entry) return;
    entry.closing = true;
    const task = (async () => {
      try {
        if (entry.database) await entry.database.close();
        await entry.opening.catch(() => {});
        await entry.database?.close();
      } finally {
        if (this.entries.get(resource) === entry) this.entries.delete(resource);
      }
    })();
    this.closing.set(resource, task);
    try { await task; } finally { if (this.closing.get(resource) === task) this.closing.delete(resource); }
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.allSettled([...this.entries.keys()].map((resource) => this.closeResource(resource)));
    await this.pool.close();
  }
}
