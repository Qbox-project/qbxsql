import { describe, expect, test } from 'bun:test';
import {
  registerSqliteExports,
  registerSqliteUnavailableExports,
  type SqliteApiError,
} from '../../src/api/sqlite.js';
import type { ExportFunction, RuntimeBindings } from '../../src/api/compatibility.js';
import type { DatabaseService } from '../../src/core/database.js';
import type { SqliteRegistry } from '../../src/sqlite/registry.js';
import type { SqliteSchemaManager } from '../../src/sqlite-schema/manager.js';

const nativeResult = {
  rows: [{ id: '9007199254740993' }],
  affectedRows: 1,
  insertId: '9007199254740993',
  fields: [{ name: 'id' }],
};
const publicResult = {
  rows: nativeResult.rows,
  changes: 1,
  lastInsertRowid: '9007199254740993',
  fields: nativeResult.fields,
};

function harness(options: {
  database?: Record<string, unknown>;
  manager?: Record<string, unknown>;
  invoker?: string;
} = {}) {
  const direct = new Map<string, ExportFunction>();
  let invoker = options.invoker ?? 'qbx_adminmenu';
  const opened: string[] = [];
  const calls: Array<{ operation: string; resource: string }> = [];
  const database = {
    state: 'ready',
    awaitConnection: async () => {},
    query: async (_sql: string, _values: unknown, context: { invokingResource: string }) => {
      calls.push({ operation: 'query', resource: context.invokingResource });
      return [{ resource: context.invokingResource }];
    },
    single: async () => ({ id: '1' }),
    scalar: async () => '1',
    executeResult: async () => nativeResult,
    transactionResults: async (_statements: unknown, resource: string) => {
      calls.push({ operation: 'transaction', resource });
      return [nativeResult];
    },
    withTransaction: async (work: (query: () => Promise<unknown>) => Promise<unknown>, resource: string) => {
      calls.push({ operation: 'startTransaction', resource });
      return work(async () => [{ id: '2' }]);
    },
    ...options.database,
  } as unknown as DatabaseService;
  const manager = {
    ensure: async (resource: string) => ({ resource, ensured: true }),
    plan: async (resource: string) => ({ resource, actions: [] }),
    adopt: async (resource: string, _schema: unknown, baseline: number) => ({ resource, baseline }),
    planAdoption: async (resource: string, _schema: unknown, baseline: number) => ({ resource, baseline, actions: [] }),
    ...options.manager,
  } as unknown as SqliteSchemaManager;
  const registry = {
    database: async (resource: string) => { opened.push(resource); return database; },
    schema: async (resource: string) => { calls.push({ operation: 'schema', resource }); return manager; },
    status: (resource: string) => { calls.push({ operation: 'status', resource }); return { state: opened.includes(resource) ? 'ready' : 'idle' }; },
    backup: async (resource: string) => { calls.push({ operation: 'backup', resource }); return { path: `@qbxsql_data/${resource}/backup.sqlite` }; },
  } as unknown as SqliteRegistry;
  const bindings: RuntimeBindings = {
    addExport: (name, method) => { direct.set(name, method); },
    addProviderExport: () => { throw new Error('SQLite must not register MySQL providers'); },
    invokingResource: () => invoker,
  };
  registerSqliteExports(registry, bindings);
  return { direct, registry, opened, calls, bindings, setInvoker(value: string) { invoker = value; } };
}

function result(method: ExportFunction, ...args: unknown[]): Promise<unknown> {
  return new Promise((resolve, reject) => method(...args, (value: unknown, error?: SqliteApiError) => error ? reject(error) : resolve(value)));
}

function failure(method: ExportFunction, args: unknown[], explicitResource?: string): Promise<SqliteApiError> {
  return new Promise((resolve, reject) => method(...args, (_value: unknown, error?: SqliteApiError) => error ? resolve(error) : reject(new Error('Expected an error')), explicitResource));
}

describe('resource-owned SQLite exports', () => {
  test('routes each caller to its own database and preserves query result shapes', async () => {
    const { direct, opened, calls, setInvoker } = harness();
    expect(await result(direct.get('sqliteQuery')!, 'SELECT 1', [])).toEqual([{ resource: 'qbx_adminmenu' }]);
    setInvoker('qbx_garages');
    expect(await result(direct.get('sqliteQuery')!, 'SELECT 1')).toEqual([{ resource: 'qbx_garages' }]);
    expect(await result(direct.get('sqliteSingle')!, 'SELECT 1', [])).toEqual({ id: '1' });
    expect(await result(direct.get('sqliteScalar')!, 'SELECT 1', [])).toBe('1');
    expect(opened).toEqual(['qbx_adminmenu', 'qbx_garages', 'qbx_garages', 'qbx_garages']);
    expect(calls).toEqual([
      { operation: 'query', resource: 'qbx_adminmenu' },
      { operation: 'query', resource: 'qbx_garages' },
    ]);
  });

  test('captures resource identity before the first asynchronous boundary', async () => {
    const { direct, opened, setInvoker } = harness();
    const query = result(direct.get('sqliteQuery')!, 'SELECT 1');
    setInvoker('other_resource');
    expect(await query).toEqual([{ resource: 'qbx_adminmenu' }]);
    expect(opened).toEqual(['qbx_adminmenu']);
  });

  test('accepts matching shim attribution and refuses attempts to access another resource', async () => {
    const { direct, opened } = harness();
    await new Promise((resolve, reject) => direct.get('sqliteQuery')!(
      'SELECT 1', [], (value: unknown, error?: SqliteApiError) => error ? reject(error) : resolve(value), 'qbx_adminmenu',
    ));
    expect(opened).toEqual(['qbx_adminmenu']);
    const error = await failure(direct.get('sqliteQuery')!, ['SELECT 1', []], 'qbx_garages');
    expect(error.code).toBe('QBXSQL_SQLITE_RESOURCE_MISMATCH');
    expect(opened).toEqual(['qbx_adminmenu']);
  });

  test('fails closed for unknown and connector-self invokers even with a claimed owner', async () => {
    for (const invoker of ['unknown', '', 'qbxsql']) {
      const { direct, opened } = harness({ invoker });
      const error = await failure(direct.get('sqliteQuery')!, ['SELECT 1', []], 'qbx_adminmenu');
      expect(error.code).toBe('QBXSQL_SQLITE_RESOURCE_UNKNOWN');
      expect(error.message).toContain('Upgrade FXServer');
      expect(opened).toEqual([]);
    }
  });

  test('all entry points enforce ownership before consulting the registry', async () => {
    const { direct, calls, opened } = harness();
    const schema = { version: 1, tables: {} };
    for (const [name, args] of [
      ['sqliteQuery', ['SELECT 1', []]], ['sqliteSingle', ['SELECT 1', []]],
      ['sqliteScalar', ['SELECT 1', []]], ['sqliteExecute', ['SELECT 1', []]],
      ['sqliteTransaction', [['SELECT 1']]], ['sqliteBackup', []],
      ['sqliteEnsureSchema', [schema]], ['sqlitePlanSchema', [schema]],
      ['sqliteAdoptSchema', [schema, 1]], ['sqlitePlanSchemaAdoption', [schema, 1]],
    ] as const) {
      expect((await failure(direct.get(name)!, [...args], 'qbx_garages')).code).toBe('QBXSQL_SQLITE_RESOURCE_MISMATCH');
    }
    for (const name of ['sqliteStatus', 'sqliteIsReady']) {
      expect(() => direct.get(name)!('qbx_garages')).toThrow();
    }
    await expect(direct.get('sqliteAwaitConnection')!('qbx_garages')).rejects.toMatchObject({ code: 'QBXSQL_SQLITE_RESOURCE_MISMATCH' });
    await expect(direct.get('sqliteStartTransaction')!(async () => true, 'qbx_garages')).rejects.toMatchObject({ code: 'QBXSQL_SQLITE_RESOURCE_MISMATCH' });
    expect(calls).toEqual([]);
    expect(opened).toEqual([]);
  });

  test('execute and statement transactions return SQLite metadata without losing large rowids', async () => {
    const { direct } = harness();
    expect(await result(direct.get('sqliteExecute')!, 'INSERT INTO sample DEFAULT VALUES RETURNING id', [])).toEqual(publicResult);
    expect(await result(direct.get('sqliteTransaction')!, [{ query: 'INSERT INTO sample DEFAULT VALUES RETURNING id' }])).toEqual([publicResult]);
  });

  test('callback transactions keep the captured owner and propagate rollback results', async () => {
    const { direct, calls, setInvoker } = harness();
    const transaction = direct.get('sqliteStartTransaction')!(async (query: (sql: string) => Promise<unknown>) => {
      expect(await query('SELECT 2')).toEqual([{ id: '2' }]);
      return false;
    });
    setInvoker('qbx_garages');
    expect(await transaction).toBe(false);
    expect(calls).toContainEqual({ operation: 'startTransaction', resource: 'qbx_adminmenu' });
  });

  test('readiness and status do not create a file until awaitConnection opens it', async () => {
    const { direct, opened } = harness();
    expect(direct.get('sqliteIsReady')!()).toBe(false);
    expect(direct.get('sqliteStatus')!()).toEqual({ state: 'idle' });
    expect(opened).toEqual([]);
    expect(await direct.get('sqliteAwaitConnection')!()).toBe(true);
    expect(direct.get('sqliteIsReady')!()).toBe(true);
    expect(opened).toEqual(['qbx_adminmenu']);
  });

  test('schema operations and backups are always scoped to the captured resource', async () => {
    const { direct, calls } = harness();
    const schema = { version: 1, tables: {} };
    expect(await result(direct.get('sqliteEnsureSchema')!, schema)).toEqual({ resource: 'qbx_adminmenu', ensured: true });
    expect(await result(direct.get('sqlitePlanSchema')!, schema)).toEqual({ resource: 'qbx_adminmenu', actions: [] });
    expect(await result(direct.get('sqliteAdoptSchema')!, schema, 1)).toEqual({ resource: 'qbx_adminmenu', baseline: 1 });
    expect(await result(direct.get('sqlitePlanSchemaAdoption')!, schema, 1)).toEqual({ resource: 'qbx_adminmenu', baseline: 1, actions: [] });
    expect(await result(direct.get('sqliteBackup')!)).toEqual({ path: '@qbxsql_data/qbx_adminmenu/backup.sqlite' });
    expect(calls.every((call) => call.resource === 'qbx_adminmenu')).toBe(true);
  });

  test('reports query and transaction argument failures without opening the database', async () => {
    const { direct, opened } = harness();
    for (const [name, args] of [
      ['sqliteQuery', [17, []]], ['sqliteQuery', ['', []]], ['sqliteQuery', ['SELECT ?', 'secret']],
      ['sqliteTransaction', ['SELECT 1']], ['sqliteTransaction', [[{ query: 17 }]]],
      ['sqliteEnsureSchema', [null]], ['sqliteAdoptSchema', [{ version: 1, tables: {} }, -1]],
    ] as const) {
      expect((await failure(direct.get(name)!, [...args])).code).toBe('QBXSQL_SQLITE_INVALID_ARGUMENT');
    }
    await expect(direct.get('sqliteStartTransaction')!(null)).rejects.toMatchObject({ code: 'QBXSQL_SQLITE_INVALID_ARGUMENT' });
    expect(() => direct.get('sqliteQuery')!('SELECT 1', [], 17)).toThrow();
    expect(opened).toEqual([]);
  });

  test('does not leak SQL, bound values, native messages, or extra fields through errors', async () => {
    const { direct } = harness({ database: {
      query: async () => {
        throw Object.assign(new Error('near "password-secret": syntax error'), {
          code: 'ERR_SQLITE_ERROR', errcode: 1, sql: 'SELECT password-secret', parameters: ['bound-secret'],
        });
      },
    } });
    const error = await failure(direct.get('sqliteQuery')!, ['SELECT password-secret', ['bound-secret']]);
    expect(error).toEqual({ code: 'ERR_SQLITE_ERROR', message: 'The SQLite operation failed.', sqliteCode: 1 });
    expect(JSON.stringify(error)).not.toContain('secret');
  });

  test('sanitizes promise and transaction query errors as well as callback errors', async () => {
    const { direct } = harness({ database: {
      withTransaction: async (work: (query: () => Promise<unknown>) => Promise<unknown>) => work(async () => {
        throw Object.assign(new Error('secret'), { code: 'SQLITE_CONSTRAINT_UNIQUE', sqliteCode: 'SQLITE_CONSTRAINT_UNIQUE' });
      }),
    } });
    let observed: unknown;
    await expect(direct.get('sqliteStartTransaction')!(async (query: (sql: string) => Promise<unknown>) => {
      try { await query('INSERT INTO t VALUES (?)'); } catch (error) { observed = error; throw error; }
    })).rejects.toMatchObject({ code: 'SQLITE_CONSTRAINT_UNIQUE' });
    expect(observed).toEqual({
      code: 'SQLITE_CONSTRAINT_UNIQUE',
      sqliteCode: 'SQLITE_CONSTRAINT_UNIQUE',
      message: 'The SQLite operation violated a database constraint.',
    });
    expect(JSON.stringify(observed)).not.toContain('secret');
  });

  test('explains operational failures without exposing filesystem paths or native SQL messages', async () => {
    for (const [code, expected] of [
      ['QBXSQL_SQLITE_UNAVAILABLE', 'Node 22.16'],
      ['QBXSQL_SQLITE_WORKER_FAILED', 'add_unsafe_worker_permission'],
      ['EPERM', 'add_filesystem_permission'],
      ['EACCES', 'add_filesystem_permission'],
      ['ERR_ACCESS_DENIED', 'add_filesystem_permission'],
      ['QBXSQL_SQLITE_RESOURCE_COLLISION', 'different resource'],
      ['QBXSQL_SQLITE_DATABASE_LIMIT', 'qbxsql_sqlite_max_databases'],
    ]) {
      const { direct } = harness({ database: { query: async () => {
        throw Object.assign(new Error('private filesystem path and secret query'), { code });
      } } });
      const error = await failure(direct.get('sqliteQuery')!, ['SELECT 1', []]);
      expect(error.message).toContain(expected!);
      expect(JSON.stringify(error)).not.toContain('secret');
    }
  });

  test('schema errors expose an actionable code without serializing plans containing SQL', async () => {
    const { direct } = harness({ manager: {
      ensure: async () => {
        throw Object.assign(new Error('secret migration SQL'), {
          code: 'QBXSQL_SQLITE_SCHEMA_MIGRATION_REQUIRED', plan: { sql: 'SELECT secret' },
        });
      },
    } });
    const error = await failure(direct.get('sqliteEnsureSchema')!, [{ version: 1, tables: {} }]);
    expect(error.code).toBe('QBXSQL_SQLITE_SCHEMA_MIGRATION_REQUIRED');
    expect(error.message).toContain('SQLite.Schema.plan');
    expect(JSON.stringify(error)).not.toContain('secret');
  });

  test('detaches rejected callback promises without treating them as database errors', async () => {
    const { direct } = harness();
    let calls = 0;
    await new Promise<void>((resolve) => direct.get('sqliteQuery')!('SELECT 1', [], () => {
      calls++;
      resolve();
      return Promise.reject(new Error('caller continuation failed'));
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
  });

  test('unavailable exports reject consistently without invoking transaction work', async () => {
    const { direct, bindings } = harness();
    registerSqliteUnavailableExports(bindings);
    expect(direct.get('sqliteIsReady')!()).toBe(false);
    expect(direct.get('sqliteStatus')!()).toMatchObject({ configured: false, state: 'disabled' });
    expect((await failure(direct.get('sqliteQuery')!, ['SELECT 1', []])).code).toBe('QBXSQL_SQLITE_NOT_CONFIGURED');
    expect((await failure(direct.get('sqliteBackup')!, [])).code).toBe('QBXSQL_SQLITE_NOT_CONFIGURED');
    await expect(direct.get('sqliteAwaitConnection')!()).rejects.toMatchObject({ code: 'QBXSQL_SQLITE_NOT_CONFIGURED' });
    let called = false;
    await expect(direct.get('sqliteStartTransaction')!(() => { called = true; })).rejects.toMatchObject({ code: 'QBXSQL_SQLITE_NOT_CONFIGURED' });
    expect(called).toBe(false);
    expect(() => direct.get('sqliteExecute')!('SELECT 1')).toThrow();
  });
});
