import assert from 'node:assert/strict';
import path from 'node:path';
import { cp, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import type { ExportFunction } from '../../src/api/compatibility.js';

function callbackResult(method: ExportFunction, ...args: unknown[]): Promise<unknown> {
  return new Promise((resolve, reject) => method(...args, (result: unknown, error: unknown) => error ? reject(error) : resolve(result)));
}

async function runScenario(mode: string) {
  const temporary = path.join(process.env.QBXSQL_SQLITE_TEST_ROOT!, mode);
  const ownPath = path.join(temporary, 'qbxsql');
  if (mode !== 'sqlite-disabled') {
    await mkdir(path.join(ownPath, 'dist'), { recursive: true });
    await cp(process.env.QBXSQL_SQLITE_WORKER!, path.join(ownPath, 'dist/sqlite-worker.cjs'));
  }
  const exports = new Map<string, ExportFunction>();
  const events = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const emitted: Array<{ name: string; payload: unknown }> = [];
  const states = new Map([['qbxsql', 'started'], ['consumer', 'started'], ['qbxsql_data', 'started']]);
  const convars: Record<string, string> = {
    qbxsql_schema_mode: 'auto',
    qbxsql_connection_wait_timeout: '1000',
    qbxsql_sqlite_workers: '1',
  };
  if (mode !== 'sqlite-disabled') convars.qbxsql_sqlite_connection_string = 'sqlite:@qbxsql_data/{resource}/main.sqlite';
  if (mode !== 'sqlite-only') convars.qbxsql_mysql_connection_string = 'mysql://root@localhost/qbox?queueLimit=unbounded';
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.GetCurrentResourceName = () => 'qbxsql';
  globals.GetInvokingResource = () => 'consumer';
  globals.GetResourcePath = (resource: string) => resource === 'qbxsql' ? ownPath : path.join(temporary, resource);
  globals.GetResourceState = (resource: string) => states.get(resource) ?? 'missing';
  globals.GetNumResources = () => 0;
  globals.GetResourceByFindIndex = () => null;
  globals.GetConvar = (name: string, fallback: string) => convars[name] ?? fallback;
  globals.exports = (name: string, method: ExportFunction) => exports.set(name, method);
  globals.on = (name: string, listener: (...args: unknown[]) => unknown) => {
    let listeners = events.get(name);
    if (!listeners) events.set(name, listeners = []);
    listeners.push(listener);
  };
  globals.emit = (name: string, payload: unknown) => emitted.push({ name, payload });
  globals.RegisterCommand = () => {};
  const runtime = await import('../../src/index.js');
  try {
    for (const name of ['sqliteQuery', 'sqliteSingle', 'sqliteScalar', 'sqliteExecute', 'sqliteTransaction',
      'sqliteAwaitConnection', 'sqliteIsReady', 'sqliteStatus', 'sqliteBackup', 'sqliteEnsureSchema',
      'sqlitePlanSchema', 'sqliteAdoptSchema', 'sqlitePlanSchemaAdoption']) assert.ok(exports.has(name), name);
    assert.equal(exports.get('sqliteIsReady')!(), false);
    assert.equal(runtime.mysqlDatabase, null);
    assert.equal(runtime.postgresDatabase, null);
    if (mode === 'sqlite-disabled') {
      assert.equal(runtime.sqlite, null, 'disabled SQLite must not construct a registry or worker');
      await assert.rejects(exports.get('sqliteAwaitConnection')!() as Promise<unknown>, { code: 'QBXSQL_SQLITE_NOT_CONFIGURED' });
      assert.deepEqual(emitted, []);
      return;
    }
    assert.ok(runtime.sqlite);
    assert.equal(exports.get('sqliteStatus')!(), null);
    assert.equal(await exports.get('sqliteAwaitConnection')!(), true);
    assert.equal(exports.get('sqliteIsReady')!(), true);
    assert.equal(await callbackResult(exports.get('sqliteScalar')!, 'SELECT 42'), 42);
    const schema = { version: 1, tables: { preferences: { columns: {
      key: { type: 'text', primary: true }, value: { type: 'text' },
    } } } };
    const ensured = await callbackResult(exports.get('sqliteEnsureSchema')!, schema) as { resource: string; version: number };
    assert.equal(ensured.resource, 'consumer');
    assert.equal(ensured.version, 1);
    await callbackResult(exports.get('sqliteExecute')!, 'INSERT INTO preferences VALUES (?, ?)', ['theme', 'dark']);
    assert.deepEqual(await callbackResult(exports.get('sqliteQuery')!, 'SELECT value FROM preferences'), [{ value: 'dark' }]);
    assert.ok(emitted.some(({ name }) => name === 'qbxsql:sqlite:ready'));
    const statuses = exports.get('getStatuses')!() as Record<string, unknown>;
    assert.equal(statuses.mysql, null);
    assert.equal(statuses.postgresql, null);
    assert.ok(statuses.sqlite);
    if (mode === 'mysql-malformed') {
      const mysqlError = await new Promise<unknown>((resolve) => exports.get('query')!('SELECT 1', [], (_value: unknown, error: unknown) => resolve(error)));
      assert.match(String(mysqlError), /queueLimit.*integer/);
    }

    states.set('consumer', 'stopped');
    for (const listener of events.get('onResourceStop') ?? []) listener('consumer');
    await runtime.sqlite!.closeResource('consumer');
    assert.equal(exports.get('sqliteStatus')!(), null);
    states.set('consumer', 'starting');
    const starting = events.get('onResourceStarting') ?? [];
    assert.ok(starting.length, 'SQLite must clear the prior stopped generation before restarted scripts execute');
    for (const listener of starting) listener('consumer');
    // Eager scripts execute before onResourceStart. Their first SQLite call must work.
    assert.equal(await exports.get('sqliteAwaitConnection')!(), true);
    assert.equal(await callbackResult(exports.get('sqliteScalar')!, 'SELECT value FROM preferences'), 'dark');
    states.set('consumer', 'started');
    for (const listener of events.get('onResourceStart') ?? []) listener('consumer');
  } finally {
    await runtime.sqlite?.close();
    await runtime.mysqlDatabase?.close();
    await runtime.postgresDatabase?.close();
  }
}

async function main() {
  const mode = process.argv[2];
  if (mode) {
    await runScenario(mode);
    console.log(`SQLite startup ${mode} passed`);
    return;
  }
  // Each process imports index exactly once with its own startup configuration.
  for (const scenario of ['sqlite-only', 'mysql-malformed', 'sqlite-disabled']) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--no-warnings', process.argv[1]!, scenario], {
        env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code === 0) { process.stdout.write(output); resolve(); }
        else reject(new Error(`SQLite startup ${scenario} failed: ${output}`));
      });
    });
  }
  console.log('SQLite startup wiring passed');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
