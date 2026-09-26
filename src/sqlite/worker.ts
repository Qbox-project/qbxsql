import { closeSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parentPort } from 'node:worker_threads';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { DriverResult } from '../core/types.js';
import { inspectSqliteStatement, type SqliteStatementInfo } from '../core/sqlite-parameters.js';
import type { SqliteWorkerRequest } from './worker-pool.js';

if (!parentPort) throw new Error('The SQLite worker must run in a worker thread.');
const port = parentPort;
const handles = new Map<string, { database: DatabaseSync; transaction: boolean }>();
const sqliteReady = import('node:sqlite').then((sqlite) => {
  if (typeof sqlite.DatabaseSync !== 'function') throw new Error('DatabaseSync is unavailable.');
  return sqlite;
}).catch((cause: unknown) => {
  throw Object.assign(new Error(
    `SQLite requires FXServer Node 22 with node:sqlite enabled. ${cause instanceof Error ? cause.message : String(cause)}`,
  ), { code: 'QBXSQL_SQLITE_UNAVAILABLE' });
});
// The first request receives the detailed initialization failure.
void sqliteReady.catch(() => {});

function serialize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(value) : value.toString();
  }
  if (value instanceof Uint8Array) return [...value];
  if (Array.isArray(value)) return value.map(serialize);
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, serialize(entry)]));
  }
  return value;
}

function bindings(values: readonly unknown[]): SQLInputValue[] {
  return values.map((value) => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (value instanceof Date) {
      const timestamp = value.getTime();
      if (!Number.isFinite(timestamp)) throw new TypeError('Invalid SQLite date parameter.');
      return timestamp;
    }
    if (value instanceof Uint8Array) {
      // A zero-capacity ArrayBuffer can expose a null data pointer, which
      // sqlite3_bind_blob() interprets as SQL NULL even at length0.
      // Keep a nonempty backing allocation while binding a zero-length view.
      return value.byteLength === 0 ? Buffer.alloc(1).subarray(0, 0) : value;
    }
    if (typeof value === 'string' || typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))) return value;
    throw new TypeError('SQLite parameters must be finite scalar values, signed 64-bit integers, or binary data. Encode JSON explicitly.');
  });
}

function isRowidInsert(database: DatabaseSync, info: SqliteStatementInfo): boolean {
  if (!info.insertTable || info.upsert) return false;
  const { name, schema } = info.insertTable;
  const tables = database.prepare('PRAGMA table_list').all();
  // Unqualified names resolve to temp before main. Attached databases are disabled.
  const table = schema
    ? tables.find((entry) => String(entry.schema).toLowerCase() === schema.toLowerCase() &&
      String(entry.name).toLowerCase() === name.toLowerCase())
    : tables.find((entry) => entry.schema === 'temp' && String(entry.name).toLowerCase() === name.toLowerCase()) ??
      tables.find((entry) => entry.schema === 'main' && String(entry.name).toLowerCase() === name.toLowerCase());
  return !!table && table.type !== 'view' && Number(table.wr) === 0;
}

function query(database: DatabaseSync, sql: string, parameters: readonly unknown[]): DriverResult {
  // Revalidate in the worker, including requests from already-normalized API paths.
  const info = inspectSqliteStatement(sql);
  if (parameters.length !== info.parameterCount) {
    throw new Error(`Expected ${info.parameterCount} SQLite parameters, received ${parameters.length}.`);
  }
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  const fields = statement.columns().map((column) => ({
    name: column.name,
    ...(column.table ? { table: column.table } : {}),
    ...(column.database ? { schema: column.database } : {}),
  }));
  const values = bindings(parameters);
  const dml = ['INSERT', 'REPLACE', 'UPDATE', 'DELETE'].includes(info.command);
  let rows: unknown[] = [];
  let changes: number | bigint = 0;
  let inserted: number | bigint | null = null;
  if (fields.length > 0) {
    rows = statement.all(...values);
    if (dml) {
      const metadata = database.prepare('SELECT changes() AS changes, last_insert_rowid() AS inserted');
      metadata.setReadBigInts(true);
      const result = metadata.get()!;
      changes = result.changes as number | bigint;
      inserted = result.inserted as number | bigint;
    }
  } else {
    const result = statement.run(...values);
    if (dml) {
      changes = result.changes;
      inserted = result.lastInsertRowid;
    }
  }
  const insertId = (info.command === 'INSERT' || info.command === 'REPLACE') &&
    changes !== 0 && changes !== 0n && isRowidInsert(database, info)
    ? serialize(inserted) as number | string | null
    : null;
  return {
    rows: serialize(rows),
    fields,
    affectedRows: Number(changes),
    changedRows: Number(changes),
    insertId,
    warningStatus: null,
    hasResultSetHeader: false,
    command: info.command,
  };
}

async function handle(request: SqliteWorkerRequest): Promise<unknown> {
  const sqlite = await sqliteReady;
  if (request.operation === 'open') {
    if (!handles.has(request.filename)) {
      if (!Number.isSafeInteger(request.busyTimeout) || request.busyTimeout! < 0 ||
        !['FULL', 'NORMAL'].includes(request.synchronous ?? '')) {
        throw new TypeError('Invalid SQLite initialization options.');
      }
      mkdirSync(dirname(request.filename), { recursive: true });
      const database = new sqlite.DatabaseSync(request.filename, {
        enableForeignKeyConstraints: true,
        enableDoubleQuotedStringLiterals: false,
        allowExtension: false,
        timeout: request.busyTimeout,
      });
      try {
        if (typeof database.prepare('SELECT 1').columns !== 'function' || typeof sqlite.backup !== 'function' ||
          typeof database.isTransaction !== 'boolean') {
          throw Object.assign(new Error('SQLite requires Node 22.16 or newer.'), { code: 'QBXSQL_SQLITE_UNAVAILABLE' });
        }
        database.exec(`PRAGMA busy_timeout=${request.busyTimeout}`);
        const journal = database.prepare('PRAGMA journal_mode=WAL').get();
        if (String(journal?.journal_mode).toLowerCase() !== 'wal') {
          throw new Error('SQLite could not enable WAL journaling for this database file.');
        }
        database.exec(`PRAGMA synchronous=${request.synchronous}`);
        database.exec('PRAGMA foreign_keys=ON');
        database.exec('PRAGMA trusted_schema=OFF');
        handles.set(request.filename, { database, transaction: false });
      } catch (error) {
        database.close();
        throw error;
      }
    }
    const database = handles.get(request.filename)!.database;
    return { version: String(database.prepare('SELECT sqlite_version() AS version').get()!.version) };
  }
  const handle = handles.get(request.filename);
  if (!handle) {
    if (request.operation === 'close' || request.operation === 'rollback') return;
    throw Object.assign(new Error('SQLite file is not open.'), { code: 'QBXSQL_SQLITE_NOT_OPEN' });
  }
  const database = handle.database;
  // ROLLBACK conflict policies and some native errors end the transaction
  // without going through our rollback operation. Retain its managed scope
  // until cleanup, and refuse further work that would otherwise autocommit.
  if (handle.transaction && !database.isTransaction &&
    (request.operation === 'query' || request.operation === 'begin' || request.operation === 'commit')) {
    throw Object.assign(new Error('SQLite rolled back the transaction; no further statements or commit are allowed.'), {
      code: 'QBXSQL_SQLITE_TRANSACTION_ABORTED',
    });
  }
  switch (request.operation) {
    case 'query':
      return query(database, request.sql!, request.parameters ?? []);
    case 'begin':
      database.exec('BEGIN IMMEDIATE');
      handle.transaction = true;
      return;
    case 'commit':
      database.exec('COMMIT');
      handle.transaction = false;
      return;
    case 'rollback':
      if (database.isTransaction) database.exec('ROLLBACK');
      handle.transaction = false;
      return;
    case 'close':
      if (database.isTransaction) database.exec('ROLLBACK');
      database.close();
      handles.delete(request.filename);
      return;
    case 'backup': {
      if (handle.transaction) throw new Error('SQLite backup cannot run inside an active transaction.');
      if (!request.destination) throw new TypeError('SQLite backup destination is required.');
      const destination = resolve(request.destination);
      const same = process.platform === 'win32'
        ? destination.toLowerCase() === request.filename.toLowerCase()
        : destination === request.filename;
      if (same) throw new Error('SQLite backup destination must be a new file.');
      mkdirSync(dirname(destination), { recursive: true });
      // Atomically reserve a new destination: node:sqlite.backup otherwise
      // overwrites existing files. SQLite's backup API includes committed WAL
      // data and preserves rowids, unlike rebuilding a database with VACUUM.
      closeSync(openSync(destination, 'wx'));
      try {
        await sqlite.backup(database, destination);
      } catch (error) {
        try { unlinkSync(destination); } catch { /* Retain the original backup error. */ }
        throw error;
      }
      return;
    }
  }
}

const sqliteCodes: Record<number, string> = {
  5: 'SQLITE_BUSY', 6: 'SQLITE_LOCKED', 7: 'SQLITE_NOMEM', 8: 'SQLITE_READONLY',
  9: 'SQLITE_INTERRUPT', 10: 'SQLITE_IOERR', 11: 'SQLITE_CORRUPT', 13: 'SQLITE_FULL',
  14: 'SQLITE_CANTOPEN', 17: 'SQLITE_SCHEMA', 18: 'SQLITE_TOOBIG', 19: 'SQLITE_CONSTRAINT',
  20: 'SQLITE_MISMATCH', 21: 'SQLITE_MISUSE', 23: 'SQLITE_AUTH', 25: 'SQLITE_RANGE', 26: 'SQLITE_NOTADB',
};

port.on('message', (request: SqliteWorkerRequest) => {
  void handle(request).then(
    (result) => port.postMessage({ id: request.id, result }),
    (error: unknown) => {
      const source = error && typeof error === 'object' ? error as Record<string, unknown> : {};
      const sqliteCode = typeof source.errcode === 'number' ? source.errcode : undefined;
      port.postMessage({
        id: request.id,
        error: {
          message: error instanceof Error ? error.message : String(error),
          code: sqliteCode !== undefined ? sqliteCodes[sqliteCode & 0xff] ?? 'SQLITE_ERROR'
            : typeof source.code === 'string' ? source.code : 'QBXSQL_SQLITE_ERROR',
          ...(sqliteCode === undefined ? {} : { sqliteCode }),
        },
      });
    },
  );
});
