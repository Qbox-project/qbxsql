import assert from 'node:assert/strict';
import path from 'node:path';
import { loadConfig } from '../../src/config.js';
import { SqliteRegistry } from '../../src/sqlite/registry.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function main() {
  const root = process.env.QBXSQL_SQLITE_TEST_ROOT!;
  globalThis.GetConvar = ((name: string, fallback: string) => name === 'qbxsql_sqlite_connection_string'
    ? 'sqlite:@qbxsql_data/{resource}/main.sqlite' : fallback) as typeof GetConvar;
  const config = { ...loadConfig().sqlite!, maxDatabases: 2, transactionTimeout: 1_000, connectionWaitTimeout: 1_000 };
  const registry = (name: string, overrides = {}) => new SqliteRegistry({ ...config, ...overrides }, {
    resourcePath: (resource) => path.join(root, name, resource),
    workerPath: process.env.QBXSQL_SQLITE_WORKER!,
  });
  const failures: unknown[] = [];
  const scenario = async (name: string, run: () => Promise<void>) => {
    try { await run(); console.log(`PASS ${name}`); }
    catch (error) { console.error(`FAIL ${name}`, error); failures.push(error); }
  };

  await scenario('stop/start while initial storage preparation is pending', async () => {
    const current = registry('opening');
    try {
      const initial = current.database('owner');
      const failedInitial = assert.rejects(initial, { code: 'QBXSQL_SQLITE_CLOSING' });
      const closing = current.closeResource('owner');
      current.startResource('owner');
      const reopened = current.database('owner');
      await Promise.all([failedInitial, closing]);
      const database = await reopened;
      assert.equal(database.state, 'ready');
      assert.equal(await database.scalar('SELECT 1'), 1);
      assert.equal(Object.keys(current.statuses()).length, 1);
    } finally { await current.close(); }
  });

  await scenario('close during a callback transaction drains beyond connection queue timeout', async () => {
    const current = registry('transaction', { connectionWaitTimeout: 25 });
    const held = deferred();
    const entered = deferred();
    try {
      const database = await current.database('owner');
      await database.query('CREATE TABLE records (value TEXT NOT NULL)');
      const transaction = database.withTransaction(async (query) => {
        await query('INSERT INTO records VALUES (?)', ['uncommitted']);
        entered.resolve();
        await held.promise;
        return true;
      }).catch(() => false);
      await entered.promise;
      const closing = current.closeResource('owner').then(() => null, (error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 75));
      held.resolve();
      await transaction;
      const closeError = await closing;
      assert.equal(closeError, null, 'closing must drain an active transaction rather than strand the registry entry');
      current.startResource('owner');
      const reopened = await current.database('owner');
      assert.notEqual(reopened, database);
      assert.equal(await reopened.scalar('SELECT COUNT(*) FROM records'), 0, 'the stopped owner transaction must roll back');
    } finally { held.resolve(); await current.close(); }
  });

  await scenario('simultaneous capacity checks include opening databases', async () => {
    const current = registry('capacity');
    try {
      const first = current.database('first');
      const second = current.database('second');
      await assert.rejects(current.database('third'), { code: 'QBXSQL_SQLITE_DATABASE_LIMIT' });
      await Promise.all([first, second]);
      await current.closeResource('first');
      assert.equal((await current.database('third')).state, 'ready');
    } finally { await current.close(); }
  });

  await scenario('unused registry does not provision storage or start a worker', async () => {
    let lookedUp = false;
    const current = new SqliteRegistry(config, {
      resourcePath: () => { lookedUp = true; throw new Error('Storage must remain unused'); },
      workerPath: path.join(root, 'worker-that-does-not-exist.cjs'),
    });
    assert.deepEqual(current.statuses(), {});
    assert.equal(current.status('owner'), null);
    await current.close();
    assert.equal(lookedUp, false);
  });

  if (process.platform === 'win32') await scenario('sequential case aliases cannot read another owner database', async () => {
    const current = registry('case-alias');
    try {
      const database = await current.database('owner');
      await database.query('CREATE TABLE private_data (value TEXT)');
      await database.query('INSERT INTO private_data VALUES (?)', ['private-owner-value']);
      await current.closeResource('owner');
      await assert.rejects(current.database('OWNER'), 'a different case owner resolves to the same Windows file and must be refused');
    } finally { await current.close(); }
  });

  if (failures.length) throw new AggregateError(failures, `${failures.length} SQLite registry race scenarios failed`);
  console.log('SQLite registry races passed');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
