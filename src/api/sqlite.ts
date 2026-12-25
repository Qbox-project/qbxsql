import { detachCallbackResult } from './callback.js';
import type { DriverResult, SqlParameters } from '../core/types.js';
import type { SqliteRegistry } from '../sqlite/registry.js';
import type { SqliteResourceSchema } from '../sqlite-schema/types.js';
import {
  createRuntimeBindings,
  normalizeTransactionStatements,
  type ExportFunction,
  type RuntimeBindings,
} from './compatibility.js';

export interface SqliteApiError {
  code: string;
  message: string;
  sqliteCode?: string | number;
}

type SqliteCallback = (result: unknown, error?: SqliteApiError) => unknown;
type TransactionWork = (
  query: (sql: string, parameters?: SqlParameters) => Promise<unknown>,
) => Promise<unknown>;

class ApiError extends Error {
  public constructor(public readonly code: string, message: string) {
    super(message);
  }
}

const safeMessages: Record<string, string> = {
  QBXSQL_SQLITE_NOT_CONFIGURED: 'SQLite is not configured. Set qbxsql_sqlite_connection_string.',
  QBXSQL_SQLITE_UNAVAILABLE: 'SQLite requires an FXServer build with Node 22.16 or newer and node:sqlite enabled.',
  QBXSQL_SQLITE_WORKER_FAILED: 'The SQLite worker could not start or stopped unexpectedly. Check add_unsafe_worker_permission "qbxsql" and the installed dist/sqlite-worker.cjs file. Pending operations were not replayed.',
  QBXSQL_SQLITE_WORKER_TIMEOUT: 'The SQLite worker timed out. The operation was not replayed; verify the database before retrying writes.',
  QBXSQL_SQLITE_STORAGE_PERMISSION: 'SQLite cannot access its storage. Check the directory permissions and add_filesystem_permission qbxsql write for the configured storage resource.',
  QBXSQL_SQLITE_STORAGE_UNAVAILABLE: 'The configured SQLite storage resource is unavailable. Install and start the storage resource before using SQLite.',
  QBXSQL_SQLITE_INVALID_STORAGE: 'SQLite storage is invalid. Use a portable relative .sqlite path; managed storage requires exactly one {resource} placeholder, and symlinks are not permitted.',
  QBXSQL_SQLITE_INVALID_RESOURCE: 'SQLite requires a portable resource name containing letters, digits, underscores or hyphens.',
  QBXSQL_SQLITE_RESOURCE_UNAVAILABLE: 'The resource owning this SQLite database is not running.',
  QBXSQL_SQLITE_RESOURCE_COLLISION: 'The SQLite file belongs to a different resource. Check resource names for case conflicts and use a separate database file.',
  QBXSQL_SQLITE_DATABASE_LIMIT: 'The SQLite open database limit has been reached. Stop unused resources or increase qbxsql_sqlite_max_databases.',
  QBXSQL_SQLITE_CLOSING: 'The resource owning this SQLite database is stopping. Wait for it to restart before making new calls.',
  QBXSQL_SQLITE_NOT_OPEN: 'The SQLite database is disconnected. Wait for SQLite.ready before making new calls.',
  QBXSQL_SQLITE_LEASE_CLOSED: 'The SQLite transaction or connection has closed.',
  QBXSQL_SQLITE_TRANSACTION_ABORTED: 'SQLite rolled back the transaction. Further statements and commit are blocked; start a new transaction after this one has finished.',
  QBXSQL_CLOSING: 'The database connector is stopping. Wait for it to restart before making new calls.',
  QBXSQL_CONNECTION_QUEUE_FULL: 'The SQLite connection queue is full. Reduce concurrent operations or increase qbxsql_sqlite_connection_queue_limit.',
  QBXSQL_CONNECTION_WAIT_TIMEOUT: 'Timed out waiting for SQLite. Check connection health and active transactions.',
  QBXSQL_SQLITE_SCHEMA_DISABLED: 'SQLite schema management is disabled.',
  QBXSQL_SQLITE_SCHEMA_MIGRATION_REQUIRED: 'The SQLite schema requires an explicit migration. Call SQLite.Schema.plan to inspect the changes.',
  QBXSQL_SQLITE_SCHEMA_PENDING_CHANGES: 'SQLite schema changes are pending. Call SQLite.Schema.plan to inspect the changes.',
  QBXSQL_SQLITE_SCHEMA_ADOPTION_REQUIRED: 'The existing SQLite schema must be adopted before it can be managed.',
  QBXSQL_SQLITE_SCHEMA_ADOPTION_CONFLICT: 'The existing SQLite schema does not match the adoption baseline. Call SQLite.Schema.planAdoption to inspect it.',
};

/** SQLite error text can contain SQL literals; never copy native error messages. */
function errorPayload(error: unknown): SqliteApiError {
  if (error instanceof ApiError) return { code: error.code, message: error.message };
  const source = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const code = source.code === 'EACCES' || source.code === 'EPERM' || source.code === 'ERR_ACCESS_DENIED'
    ? 'QBXSQL_SQLITE_STORAGE_PERMISSION'
    : typeof source.code === 'string' && /^(?:QBXSQL_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+|ERR_SQLITE_[A-Z0-9_]+)$/.test(source.code)
      ? source.code : 'QBXSQL_SQLITE_ERROR';
  const payload: SqliteApiError = {
    code,
    message: safeMessages[code] ?? 'The SQLite operation failed.',
  };
  const sqliteCode = source.sqliteCode ?? source.errcode;
  if (typeof sqliteCode === 'number' && Number.isSafeInteger(sqliteCode)) payload.sqliteCode = sqliteCode;
  else if (typeof sqliteCode === 'string' && /^SQLITE_[A-Z0-9_]+$/.test(sqliteCode)) payload.sqliteCode = sqliteCode;
  const primaryCode = typeof sqliteCode === 'number' ? sqliteCode & 255 : null;
  if (code.includes('BUSY') || code.includes('LOCKED') || primaryCode === 5 || primaryCode === 6) payload.message = 'The SQLite database is busy. Retry the operation after the active transaction completes.';
  else if (code.includes('CONSTRAINT') || primaryCode === 19) payload.message = 'The SQLite operation violated a database constraint.';
  else if (code.includes('CANTOPEN') || code.includes('READONLY') || primaryCode === 3 || primaryCode === 8 || primaryCode === 14) payload.message = safeMessages.QBXSQL_SQLITE_STORAGE_PERMISSION!;
  return payload;
}

/** Capture this before awaiting: CFX invocation attribution is synchronous. */
function owner(explicit: unknown, runtime: RuntimeBindings): string {
  const invoking = runtime.invokingResource();
  const own = typeof GetCurrentResourceName === 'function' ? GetCurrentResourceName() : 'qbxsql';
  if (!invoking || invoking === 'unknown' || invoking === own) {
    throw new ApiError('QBXSQL_SQLITE_RESOURCE_UNKNOWN', 'SQLite could not identify the calling resource. Upgrade FXServer to a SQLite-supported build; stock Linux build 35245 is verified.');
  }
  if (explicit !== undefined && explicit !== null && explicit !== invoking) {
    throw new ApiError('QBXSQL_SQLITE_RESOURCE_MISMATCH', 'SQLite databases are owned by the calling resource.');
  }
  return invoking;
}

function assertCallback(callback: unknown): asserts callback is SqliteCallback | undefined {
  if (callback !== undefined && callback !== null && typeof callback !== 'function') {
    throw new ApiError('QBXSQL_SQLITE_INVALID_ARGUMENT', 'The SQLite callback must be a function.');
  }
}

function assertQuery(query: unknown, parameters: unknown): void {
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new ApiError('QBXSQL_SQLITE_INVALID_ARGUMENT', 'The SQLite query must be a nonempty string.');
  }
  if (parameters !== undefined && parameters !== null && typeof parameters !== 'object') {
    throw new ApiError('QBXSQL_SQLITE_INVALID_ARGUMENT', 'SQLite parameters must be an array.');
  }
}

function invokeCallback(callback: SqliteCallback | undefined, result: unknown, error?: SqliteApiError): void {
  if (!callback) {
    if (error) console.error(`[qbxsql] SQLite operation failed: ${error.code}: ${error.message}`);
    return;
  }
  try {
    detachCallbackResult(callback(result, error));
  } catch {
    // A resource callback can throw data of its own. Do not log its contents.
    console.error('[qbxsql] SQLite callback failed in the calling resource.');
  }
}

function publicResult(result: DriverResult): Record<string, unknown> {
  return {
    rows: result.rows,
    changes: result.affectedRows ?? 0,
    lastInsertRowid: result.insertId,
    fields: result.fields,
  };
}

export function registerSqliteExports(
  registry: SqliteRegistry,
  bindings: RuntimeBindings | null = createRuntimeBindings(),
): Record<string, ExportFunction> {
  const runtime: RuntimeBindings = bindings ?? {
    addExport() {},
    addProviderExport() {},
    invokingResource: () => 'unknown',
  };

  function run(callback: SqliteCallback | undefined, explicit: unknown, work: (resource: string) => Promise<unknown>): void {
    assertCallback(callback);
    try {
      const resource = owner(explicit, runtime);
      void Promise.resolve(work(resource)).then(
        (result) => invokeCallback(callback, result),
        (error: unknown) => invokeCallback(callback, null, errorPayload(error)),
      );
    } catch (error) {
      invokeCallback(callback, null, errorPayload(error));
    }
  }

  function promised(explicit: unknown, work: (resource: string) => Promise<unknown>): Promise<unknown> {
    try {
      const resource = owner(explicit, runtime);
      return Promise.resolve(work(resource)).catch((error: unknown) => { throw errorPayload(error); });
    } catch (error) {
      return Promise.reject(errorPayload(error));
    }
  }

  function immediate(explicit: unknown, work: (resource: string) => unknown): unknown {
    try { return work(owner(explicit, runtime)); }
    catch (error) { throw errorPayload(error); }
  }

  function queryMethod(operation: 'query' | 'single' | 'scalar' | 'executeResult'): ExportFunction {
    return (query: string, parameters?: SqlParameters | SqliteCallback, callback?: SqliteCallback, explicitResource?: string) => {
      const values = typeof parameters === 'function' ? undefined : parameters;
      const done = typeof parameters === 'function' ? parameters : callback;
      run(done, explicitResource, async (resource) => {
        assertQuery(query, values);
        const database = await registry.database(resource);
        if (operation === 'executeResult') return publicResult(await database.executeResult(query, values, { invokingResource: resource }));
        return database[operation](query, values, { invokingResource: resource });
      });
    };
  }

  function schemaMethod(operation: 'ensure' | 'plan' | 'adopt' | 'planAdoption'): ExportFunction {
    const adoption = operation === 'adopt' || operation === 'planAdoption';
    return (schema: SqliteResourceSchema, ...args: unknown[]) => {
      const baseline = adoption ? args[0] : undefined;
      const callback = args[adoption ? 1 : 0];
      const explicit = args[adoption ? 2 : 1];
      assertCallback(callback);
      run(callback, explicit, async (resource) => {
        if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
          throw new ApiError('QBXSQL_SQLITE_INVALID_ARGUMENT', 'The SQLite schema must be an object.');
        }
        if (adoption && (typeof baseline !== 'number' || !Number.isSafeInteger(baseline) || baseline < 0)) {
          throw new ApiError('QBXSQL_SQLITE_INVALID_ARGUMENT', 'The adoption baseline must be a nonnegative integer.');
        }
        const manager = await registry.schema(resource);
        if (operation === 'adopt' || operation === 'planAdoption') return manager[operation](resource, schema, baseline as number);
        return manager[operation](resource, schema);
      });
    };
  }

  const api: Record<string, ExportFunction> = {
    sqliteQuery: queryMethod('query'),
    sqliteSingle: queryMethod('single'),
    sqliteScalar: queryMethod('scalar'),
    sqliteExecute: queryMethod('executeResult'),
    sqliteTransaction(queries: unknown, callback?: SqliteCallback, explicitResource?: string) {
      run(callback, explicitResource, async (resource) => {
        let statements;
        try {
          statements = normalizeTransactionStatements(queries);
          for (const statement of statements) assertQuery(statement.query, statement.parameters);
        } catch {
          throw new ApiError('QBXSQL_SQLITE_INVALID_ARGUMENT', 'SQLite transaction statements must contain valid queries and parameters.');
        }
        const database = await registry.database(resource);
        return (await database.transactionResults(statements, resource)).map(publicResult);
      });
    },
    sqliteStartTransaction(work: TransactionWork, explicitResource?: string) {
      return promised(explicitResource, async (resource) => {
        if (typeof work !== 'function') throw new ApiError('QBXSQL_SQLITE_INVALID_ARGUMENT', 'The transaction callback must be a function.');
        const database = await registry.database(resource);
        return database.withTransaction(async (query) => work(async (sql, parameters) => {
          try {
            assertQuery(sql, parameters);
            return await query(sql, parameters);
          } catch (error) { throw errorPayload(error); }
        }), resource);
      });
    },
    sqliteAwaitConnection(explicitResource?: string) {
      return promised(explicitResource, async (resource) => {
        await (await registry.database(resource)).awaitConnection();
        return true;
      });
    },
    sqliteIsReady(explicitResource?: string) {
      return immediate(explicitResource, (resource) => {
        const status = registry.status(resource);
        return !!status && typeof status === 'object' && 'state' in status && status.state === 'ready';
      });
    },
    sqliteStatus(explicitResource?: string) {
      return immediate(explicitResource, (resource) => registry.status(resource));
    },
    sqliteBackup(callback?: SqliteCallback, explicitResource?: string) {
      run(callback, explicitResource, (resource) => registry.backup(resource));
    },
    sqliteEnsureSchema: schemaMethod('ensure'),
    sqlitePlanSchema: schemaMethod('plan'),
    sqliteAdoptSchema: schemaMethod('adopt'),
    sqlitePlanSchemaAdoption: schemaMethod('planAdoption'),
  };
  for (const [name, method] of Object.entries(api)) runtime.addExport(name, method);
  return api;
}

export function registerSqliteUnavailableExports(
  bindings: RuntimeBindings | null = createRuntimeBindings(),
  reason?: { code: string; message: string },
): void {
  if (!bindings) return;
  const failure = reason ?? {
    code: 'QBXSQL_SQLITE_NOT_CONFIGURED',
    message: safeMessages.QBXSQL_SQLITE_NOT_CONFIGURED!,
  };
  const unavailable = (...args: unknown[]) => {
    const callback = [...args].reverse().find((entry) => typeof entry === 'function') as SqliteCallback | undefined;
    if (callback) invokeCallback(callback, null, { ...failure });
    else throw { ...failure };
  };
  for (const name of [
    'sqliteQuery', 'sqliteSingle', 'sqliteScalar', 'sqliteExecute', 'sqliteTransaction',
    'sqliteBackup', 'sqliteEnsureSchema', 'sqlitePlanSchema', 'sqliteAdoptSchema', 'sqlitePlanSchemaAdoption',
  ]) bindings.addExport(name, unavailable);
  // The transaction work function is not a completion callback.
  const unavailablePromise = async () => { throw { ...failure }; };
  bindings.addExport('sqliteAwaitConnection', unavailablePromise);
  bindings.addExport('sqliteStartTransaction', unavailablePromise);
  bindings.addExport('sqliteIsReady', () => false);
  bindings.addExport('sqliteStatus', () => ({ configured: false, state: 'disabled', error: { ...failure } }));
}
