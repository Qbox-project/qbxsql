import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { QbxSqlConfig } from '../../src/config.js';
import { DatabaseService } from '../../src/core/database.js';
import { SqliteDriver, isFatalSqliteError } from '../../src/drivers/sqlite.js';
import { SqliteWorkerPool } from '../../src/sqlite/worker-pool.js';

const config: QbxSqlConfig = {
  connectionString: 'sqlite:test', connectionLimit: 1, connectTimeout: 1_000,
  slowQueryWarning: 0, debug: false, transactionIsolationLevel: 'SERIALIZABLE',
  connectionWaitTimeout: 1_000, connectionQueueLimit: 100, healthInterval: 60_000,
  connectionRetryMax: 1_000, transactionTimeout: 30,
  schemaMode: 'auto', schemaAllowBlocking: false,
};

async function main(): Promise<void> {
  const root = process.env.QBXSQL_SQLITE_TEST_ROOT!;
  const pool = new SqliteWorkerPool({ size: 2, workerPath: process.env.QBXSQL_SQLITE_WORKER!, requestTimeout: 5_000 });
  const filename = join(root, 'files', 'first.sqlite');
  const driver = new SqliteDriver(config, { filename, workerPool: pool, busyTimeout: 25, synchronous: 'FULL' });
  const second = new SqliteDriver(config, { filename: join(root, 'files', 'second.sqlite'), workerPool: pool, busyTimeout: 25, synchronous: 'FULL' });
  const services: DatabaseService[] = [];
  const extras: SqliteDriver[] = [];
  try {
    await Promise.all([driver.connect(), driver.connect(), second.connect()]);
    assert.equal(driver.ready, true);
    assert.match(driver.serverVersion!, /^3\./);
    assert.deepEqual((await driver.query('PRAGMA foreign_keys')).rows, [{ foreign_keys: 1 }]);
    assert.deepEqual((await driver.query('PRAGMA journal_mode')).rows, [{ journal_mode: 'wal' }]);
    assert.deepEqual((await driver.query('PRAGMA synchronous')).rows, [{ synchronous: 2 }]);

    await driver.query('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT UNIQUE, payload BLOB)');
    let result = await driver.query('INSERT INTO items(label, payload) VALUES (?, ?)', ['first', Buffer.from([0, 128, 255])]);
    assert.equal(result.insertId, 1);
    assert.equal(result.affectedRows, 1);
    assert.deepEqual(result.rows, []);
    result = await driver.query('SELECT id, label, payload FROM items');
    assert.deepEqual(result.rows, [{ id: 1, label: 'first', payload: [0, 128, 255] }]);
    assert.equal(result.affectedRows, 0);
    assert.equal(result.insertId, null);
    assert.deepEqual((await driver.query('SELECT ? AS large, ? AS truth, ? AS stamp, ? AS nil',
      [9_007_199_254_740_993n, true, new Date(123), null])).rows,
    [{ large: '9007199254740993', truth: 1, stamp: 123, nil: null }]);
    assert.deepEqual((await driver.query('SELECT ? AS smallest, ? AS largest',
      [-(1n << 63n), (1n << 63n) - 1n])).rows,
    [{ smallest: '-9223372036854775808', largest: '9223372036854775807' }]);
    const [blobSql, blobValues] = driver.normalizeParameters('SELECT ? AS bytes',
      [{ __qbxsql_sqlite_blob: { 1: 0, 2: 128, 3: 255 } }]);
    assert.deepEqual((await driver.query(blobSql, blobValues)).rows, [{ bytes: [0, 128, 255] }]);
    assert.deepEqual((await driver.query('SELECT typeof(?) AS kind, length(?) AS size, ? AS bytes',
      [Buffer.alloc(0), Buffer.alloc(0), Buffer.alloc(0)])).rows,
    [{ kind: 'blob', size: 0, bytes: [] }]);
    assert.deepEqual((await driver.query("SELECT X'' AS bytes")).rows, [{ bytes: [] }]);

    result = await driver.query(`WITH value(label) AS (SELECT ?) INSERT INTO items(label) SELECT label FROM value RETURNING id`, ['returned']);
    assert.deepEqual(result.rows, [{ id: 2 }]);
    assert.equal(result.insertId, 2);
    assert.equal(result.affectedRows, 1);
    result = await driver.query('UPDATE items SET label = ? WHERE id = ? RETURNING id', ['changed', 2]);
    assert.equal(result.insertId, null);
    assert.equal(result.affectedRows, 1);
    result = await driver.query('INSERT OR IGNORE INTO items(label) VALUES (?)', ['first']);
    assert.equal(result.insertId, null);
    assert.equal(result.affectedRows, 0);
    result = await driver.query('INSERT INTO items(label) VALUES (?) ON CONFLICT(label) DO UPDATE SET label=excluded.label', ['first']);
    assert.equal(result.insertId, null);
    await driver.query('CREATE TABLE natural (id TEXT PRIMARY KEY) WITHOUT ROWID');
    assert.equal((await driver.query('INSERT INTO natural VALUES (?)', ['a'])).insertId, null);

    for (const sql of ['SELECT 1; INSERT INTO items(label) VALUES (\'bad\')', "ATTACH 'other.sqlite' AS other",
      'BEGIN', 'SAVEPOINT other', 'PRAGMA foreign_keys=OFF', 'PRAGMA journal_mode(DELETE)', 'VACUUM']) {
      await assert.rejects(driver.query(sql));
    }
    await assert.rejects(driver.query("SELECT load_extension('not-a-library')"));
    await driver.query('CREATE TABLE children (parent INTEGER REFERENCES items(id))');
    await assert.rejects(driver.query('INSERT INTO children VALUES (999)'), { code: 'SQLITE_CONSTRAINT' });

    const transaction = await driver.acquire();
    await transaction.beginTransaction();
    await transaction.query('INSERT INTO items(label) VALUES (?)', ['transaction']);
    let ordinaryCompleted = false;
    const ordinary = driver.query('INSERT INTO items(label) VALUES (?)', ['ordinary']).then(() => { ordinaryCompleted = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(ordinaryCompleted, false, 'ordinary queries must wait outside another lease transaction');
    assert.equal(driver.getPoolStatus().queued, 1);
    assert.deepEqual((await second.query('SELECT 42 AS answer')).rows, [{ answer: 42 }]);
    await transaction.rollback();
    transaction.release();
    await ordinary;
    assert.deepEqual((await driver.query("SELECT COUNT(*) AS count FROM items WHERE label='transaction'")).rows, [{ count: 0 }]);

    const abandoned = await driver.acquire();
    await abandoned.beginTransaction();
    await abandoned.query('INSERT INTO items(label) VALUES (?)', ['abandoned']);
    abandoned.destroy();
    assert.deepEqual((await driver.query("SELECT COUNT(*) AS count FROM items WHERE label='abandoned'")).rows, [{ count: 0 }]);
    await assert.rejects(abandoned.query('SELECT 1'), { code: 'QBXSQL_SQLITE_LEASE_CLOSED' });

    const service = new DatabaseService(driver, { ...config, transactionTimeout: 1_000 });
    services.push(service);
    await service.connect();
    await assert.rejects(service.withTransaction(async (query) => {
      await query('INSERT INTO items(label) VALUES (?)', ['timed-out']);
      return new Promise(() => {});
    }), /Transaction timed out/);
    assert.equal(await service.scalar("SELECT COUNT(*) FROM items WHERE label='timed-out'"), 0);

    // SQLite can end a transaction itself. Catching that statement error must
    // not let later calls through the same callback silently autocommit.
    await service.query('CREATE TABLE rollback_guard (id INTEGER PRIMARY KEY, label TEXT UNIQUE ON CONFLICT ROLLBACK)');
    await service.query("INSERT INTO rollback_guard VALUES (1, 'existing')");
    const abortedTransaction = { code: 'QBXSQL_SQLITE_TRANSACTION_ABORTED' };
    assert.equal(await service.withTransaction(async (query) => {
      await query("INSERT INTO rollback_guard VALUES (2, 'rolled-back')");
      await assert.rejects(query("INSERT OR ROLLBACK INTO rollback_guard VALUES (1, 'duplicate')"), { code: 'SQLITE_CONSTRAINT' });
      await assert.rejects(query("INSERT INTO rollback_guard VALUES (3, 'must-not-commit')"), abortedTransaction);
      return false;
    }), false, 'explicit rollback after an automatic rollback must complete normally');
    assert.deepEqual(await service.query('SELECT id FROM rollback_guard ORDER BY id'), [{ id: 1 }]);

    await assert.rejects(service.withTransaction(async (query) => {
      await query("INSERT INTO rollback_guard VALUES (2, 'rolled-back')");
      // Table-level conflict policies can also roll back an ordinary INSERT.
      await assert.rejects(query("INSERT INTO rollback_guard VALUES (3, 'existing')"), { code: 'SQLITE_CONSTRAINT' });
      return true;
    }), abortedTransaction, 'swallowing the statement error must not report a successful commit');
    assert.deepEqual(await service.query('SELECT id FROM rollback_guard ORDER BY id'), [{ id: 1 }]);
    assert.equal(service.getStatus().totals.reconnects, 0, 'automatic rollback cleanup must not discard the worker');

    // Default ABORT constraints end only the statement, so recovery inside the
    // still-active transaction remains supported.
    assert.equal(await service.withTransaction(async (query) => {
      await assert.rejects(query('INSERT INTO items(label) VALUES (?)', ['first']), { code: 'SQLITE_CONSTRAINT' });
      await query('INSERT INTO items(label) VALUES (?)', ['after-recoverable-constraint']);
      return true;
    }), true);
    assert.equal(await service.scalar("SELECT COUNT(*) FROM items WHERE label='after-recoverable-constraint'"), 1);

    // A competing SQLite connection must yield a bounded busy error without
    // treating normal file contention as a fatal network-style disconnect.
    const competing = new DatabaseSync(filename);
    try {
      competing.exec('BEGIN IMMEDIATE');
      await assert.rejects(driver.query('INSERT INTO items(label) VALUES (?)', ['busy']), (error: unknown) => {
        assert.equal((error as { code: string }).code, 'SQLITE_BUSY');
        assert.equal(isFatalSqliteError(error), false);
        return true;
      });
      assert.equal(driver.ready, true);
    } finally {
      competing.exec('ROLLBACK');
      competing.close();
    }

    const destination = join(root, 'snapshots', 'snapshot.sqlite');
    await driver.backup(destination);
    assert.equal(existsSync(destination), true);
    await assert.rejects(driver.backup(destination));
    await assert.rejects(driver.backup(filename));
    const backup = new SqliteDriver(config, { filename: destination, workerPool: pool, busyTimeout: 25, synchronous: 'FULL' });
    extras.push(backup);
    await backup.connect();
    assert.deepEqual((await backup.query('SELECT label FROM items ORDER BY id')).rows,
      (await driver.query('SELECT label FROM items ORDER BY id')).rows);

    await service.close();
    services.pop();
    assert.equal(existsSync(filename), true);
    await driver.connect();
    assert.deepEqual((await driver.query("SELECT label FROM items WHERE id=1")).rows, [{ label: 'first' }]);
    console.log('sqlite-driver-native-ok');
  } finally {
    await Promise.allSettled(services.map((service) => service.close()));
    await Promise.allSettled([driver, second, ...extras].map((entry) => entry.close()));
    await pool.close();
  }
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
