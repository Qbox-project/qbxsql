import assert from 'node:assert/strict';
import path from 'node:path';
import { loadConfig } from '../../src/config.js';
import { SqliteRegistry } from '../../src/sqlite/registry.js';
import { registerSqliteExports } from '../../src/api/sqlite.js';
import type { ExportFunction } from '../../src/api/compatibility.js';

async function main() {
  const root = process.env.QBXSQL_SQLITE_TEST_ROOT!;
  globalThis.GetConvar = ((name: string, fallback: string) => name === 'qbxsql_sqlite_connection_string'
    ? 'sqlite:@qbxsql_data/{resource}/main.sqlite' : fallback) as typeof GetConvar;
  const config = { ...loadConfig().sqlite!, maxDatabases: 2, transactionTimeout: 100, connectionWaitTimeout: 1_000 };
  const options = { resourcePath: (resource: string) => path.join(root, resource), workerPath: process.env.QBXSQL_SQLITE_WORKER! };
  const registry = new SqliteRegistry(config, options);
  try {
    assert.deepEqual(registry.statuses(), {});
    const [admin, same, garage] = await Promise.all([registry.database('qbx_adminmenu'), registry.database('qbx_adminmenu'), registry.database('qbx_garages')]);
    assert.equal(admin, same, 'simultaneous opens must deduplicate');
    const schema = { version: 1, tables: { preferences: { columns: { key: { type: 'text' as const, primary: true }, value: { type: 'text' as const } } } } };
    await (await registry.schema('qbx_adminmenu')).ensure('qbx_adminmenu', schema);
    await (await registry.schema('qbx_garages')).ensure('qbx_garages', schema);
    await admin.query('INSERT INTO preferences VALUES (?, ?)', ['theme', 'dark']);
    await garage.query('INSERT INTO preferences VALUES (?, ?)', ['theme', 'light']);
    assert.equal(await admin.scalar('SELECT value FROM preferences'), 'dark');
    assert.equal(await garage.scalar('SELECT value FROM preferences'), 'light');
    assert.equal(registry.status('qbx_adminmenu')?.databaseFamily, 'SQLite');
    await assert.rejects(registry.database('QBX_adminmenu'), { code: 'QBXSQL_SQLITE_RESOURCE_COLLISION' });
    await assert.rejects(registry.database('third'), { code: 'QBXSQL_SQLITE_DATABASE_LIMIT' });
    const api = new Map<string, ExportFunction>();
    registerSqliteExports(registry, { addExport: (name, fn) => api.set(name, fn), addProviderExport() {}, invokingResource: () => 'qbx_adminmenu' });
    const value = await new Promise((resolve, reject) => api.get('sqliteScalar')!('SELECT value FROM preferences', [], (result: unknown, error: unknown) => error ? reject(error) : resolve(result), 'qbx_adminmenu'));
    assert.equal(value, 'dark');
    const backup = await registry.backup('qbx_adminmenu');
    assert.ok(backup.path.includes('.backup-'));
    const { DatabaseSync } = await import('node:sqlite');
    const snapshot = new DatabaseSync(backup.path, { readOnly: true });
    try { assert.equal(snapshot.prepare('SELECT value FROM preferences').get()!.value, 'dark'); }
    finally { snapshot.close(); }
    await registry.closeResource('qbx_adminmenu');
    assert.equal(registry.status('qbx_adminmenu'), null);
    await assert.rejects(registry.database('qbx_adminmenu'), { code: 'QBXSQL_SQLITE_CLOSING' });
    assert.equal(await garage.scalar('SELECT value FROM preferences'), 'light');
    registry.startResource('qbx_adminmenu');
    const reopened = await registry.database('qbx_adminmenu');
    assert.notEqual(reopened, admin);
    assert.equal(await reopened.scalar('SELECT value FROM preferences'), 'dark');
    await assert.rejects(admin.scalar('SELECT 1'), { code: 'QBXSQL_CLOSING' });
    console.log('SQLite registry lifecycle, isolation, schema and backup passed');
  } finally { await registry.close(); }
  const registry2 = new SqliteRegistry(config, options);
  try { assert.equal(await (await registry2.database('qbx_adminmenu')).scalar('SELECT value FROM preferences'), 'dark'); }
  finally { await registry2.close(); }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
