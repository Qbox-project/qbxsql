import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, test } from 'node:test';
import path from 'node:path';
import { loadConfig } from '../../src/config.js';
import { DatabaseService } from '../../src/core/database.js';
import { SqliteDriver } from '../../src/drivers/sqlite.js';
import { SqliteWorkerPool } from '../../src/sqlite/worker-pool.js';
import {
  SqliteSchemaAdoptionConflictError, SqliteSchemaAdoptionRequiredError,
  SqliteSchemaDisabledError, SqliteSchemaManager, SqliteSchemaMigrationRequiredError,
  SqliteSchemaPendingChangesError,
} from '../../src/sqlite-schema/manager.js';
import type { SqliteResourceSchema } from '../../src/sqlite-schema/types.js';

// Keep all assertions in the native subprocess, where the production worker runs.
function expect(value: any) {
  const includes = (message: string) => (error: unknown) => error instanceof Error && error.message.includes(message);
  return {
    toBe: (expected: unknown) => assert.strictEqual(value, expected),
    toEqual: (expected: unknown) => assert.deepStrictEqual(value, expected),
    toHaveLength: (length: number) => assert.strictEqual(value.length, length),
    toContain: (expected: unknown) => assert.ok(value.includes(expected)),
    toThrow: (message: string) => assert.throws(value, includes(message)),
    rejects: {
      toThrow: (message: string) => assert.rejects(value, includes(message)),
      toBeInstanceOf: (constructor: new (...args: any[]) => Error) => assert.rejects(value, constructor),
    },
  };
}

const cleanup: Array<() => Promise<void>> = [];
let nextDatabase = 0;
async function harness(options: { mode?: 'auto' | 'plan' | 'off'; allowBlocking?: boolean } = {}) {
  globalThis.GetConvar = ((name: string, fallback: string) => name === 'qbxsql_sqlite_connection_string' ? 'sqlite:@qbxsql_data/{resource}/main.sqlite' : fallback) as typeof GetConvar;
  const config = { ...loadConfig().sqlite!, healthInterval: 60_000 };
  const filename = path.join(process.env.QBXSQL_SQLITE_TEST_ROOT!, `schema-${++nextDatabase}.sqlite`);
  const pool = new SqliteWorkerPool({ size: 1, workerPath: process.env.QBXSQL_SQLITE_WORKER! });
  const driver = new SqliteDriver(config, { filename, workerPool: pool, busyTimeout: 1_000, synchronous: 'FULL' });
  const service = new DatabaseService(driver, config);
  await driver.connect();
  await service.connect();
  const direct = new DatabaseSync(filename);
  direct.exec('PRAGMA foreign_keys=ON');
  cleanup.push(async () => { direct.close(); await service.close(); await pool.close(); });
  let acquired = 0;
  let maxAcquired = 0;
  const acquire = driver.acquire.bind(driver);
  driver.acquire = async () => {
    const connection = await acquire();
    acquired++;
    maxAcquired = Math.max(maxAcquired, acquired);
    let released = false;
    return {
      query: connection.query.bind(connection), execute: connection.execute.bind(connection),
      beginTransaction: connection.beginTransaction.bind(connection), commit: connection.commit.bind(connection), rollback: connection.rollback.bind(connection),
      release() { if (!released) { released = true; acquired--; } connection.release(); },
      destroy() { if (!released) { released = true; acquired--; } connection.destroy(); },
    };
  };
  // Out-of-lease queries would deadlock the single connection; reject them here
  // so a regression fails immediately with a useful message.
  service.query = async () => { throw new Error('Schema queries must use the reserved connection.'); };
  const plain = (value: unknown) => value === undefined ? null : JSON.parse(JSON.stringify(value));
  const sqlite = {
    exec: direct.exec.bind(direct),
    query(sql: string) {
      const statement = direct.prepare(sql);
      return { get: () => plain(statement.get()), all: () => plain(statement.all()) as Record<string, unknown>[], run: () => statement.run() };
    },
  };
  return { sqlite, manager: new SqliteSchemaManager(service, options), service, get acquired() { return acquired; }, get maxAcquired() { return maxAcquired; } };
}
function schema(version = 1): SqliteResourceSchema {
  return { version, tables: { preferences: { columns: {
    license: { type: 'text', primary: true }, theme: { type: 'text', default: 'dark' },
  } } } };
}

afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });

describe('SQLite schema manager with a real SQLite database', () => {
  test('creates a STRICT schema and is idempotent without leaking its lease', async () => {
    const h = await harness();
    const first = await h.manager.ensure('qbx_adminmenu', schema());
    expect(first.appliedActions).toHaveLength(1);
    expect(h.sqlite.query("SELECT strict FROM pragma_table_list WHERE name='preferences'").get()).toEqual({ strict: 1 });
    expect((await h.manager.ensure('qbx_adminmenu', schema())).appliedActions).toEqual([]);
    expect(h.acquired).toBe(0);
    h.sqlite.query("INSERT INTO preferences (license) VALUES ('abc')").run();
    expect(h.sqlite.query('SELECT theme FROM preferences').get()).toEqual({ theme: 'dark' });
  });

  test('dry plans and disabled/plan modes create no metadata or tables', async () => {
    const h = await harness();
    expect((await h.manager.plan('admin', schema())).actions[0]?.kind).toBe('createTable');
    expect(h.sqlite.query('SELECT name FROM sqlite_schema').all()).toEqual([]);
    await expect(new SqliteSchemaManager(h.service, { mode: 'off' }).ensure('admin', schema())).rejects.toBeInstanceOf(SqliteSchemaDisabledError);
    await expect(new SqliteSchemaManager(h.service, { mode: 'plan' }).ensure('admin', schema())).rejects.toBeInstanceOf(SqliteSchemaPendingChangesError);
    expect(h.sqlite.query('SELECT name FROM sqlite_schema').all()).toEqual([]);
  });

  test('serializes concurrent ensures using one reserved connection each', async () => {
    const h = await harness();
    const results = await Promise.all(Array.from({ length: 6 }, () => h.manager.ensure('admin', schema())));
    expect(results.filter((result) => result.appliedActions.length > 0)).toHaveLength(1);
    expect(h.maxAcquired).toBe(1);
    expect(h.acquired).toBe(0);
  });

  test('isolates identical table names and validates persistent resource ownership', async () => {
    const left = await harness();
    const right = await harness();
    await left.manager.ensure('admin', schema());
    await right.manager.ensure('garages', schema());
    left.sqlite.exec("INSERT INTO preferences (license, theme) VALUES ('abc', 'light')");
    expect(right.sqlite.query('SELECT * FROM preferences').all()).toEqual([]);
    await expect(left.manager.ensure('garages', schema())).rejects.toBeInstanceOf(SqliteSchemaAdoptionConflictError);
    await expect(left.manager.plan('garages', schema())).rejects.toBeInstanceOf(SqliteSchemaAdoptionConflictError);
  });

  test('applies safe additions without dropping rows and blocks destructive drift', async () => {
    const h = await harness();
    await h.manager.ensure('admin', schema());
    h.sqlite.exec("INSERT INTO preferences (license) VALUES ('abc')");
    const next = schema();
    next.tables.preferences!.columns.note = { type: 'text', nullable: true };
    const added = await h.manager.ensure('admin', next);
    expect(added.appliedActions).toHaveLength(1);
    expect(added.warnings.join(' ')).toContain('without a version bump');
    expect(h.sqlite.query('SELECT * FROM preferences').get()).toEqual({ license: 'abc', theme: 'dark', note: null });
    delete next.tables.preferences!.columns.theme;
    await expect(h.manager.ensure('admin', next)).rejects.toBeInstanceOf(SqliteSchemaMigrationRequiredError);
    expect(h.sqlite.query('SELECT theme FROM preferences').get()).toEqual({ theme: 'dark' });
  });

  test('records versioned migrations atomically and refuses edited history and downgrades', async () => {
    const h = await harness({ allowBlocking: true });
    await h.manager.ensure('admin', schema());
    const next = schema(2);
    next.tables.preferences!.columns.style = next.tables.preferences!.columns.theme!;
    delete next.tables.preferences!.columns.theme;
    next.migrations = [{ version: 2, name: 'rename theme', allowBlocking: true, operations: [{ type: 'renameColumn', table: 'preferences', from: 'theme', to: 'style' }] }];
    expect((await h.manager.ensure('admin', next)).appliedMigrations).toEqual([2]);
    expect((await h.manager.ensure('admin', next)).appliedMigrations).toEqual([]);
    await expect(h.manager.ensure('admin', schema())).rejects.toThrow('downgrade');
    next.migrations[0]!.name = 'edited history';
    await expect(h.manager.ensure('admin', next)).rejects.toThrow('changed or removed');
    expect(h.acquired).toBe(0);
  });

  test('fresh installs baseline history without replaying old migrations', async () => {
    const h = await harness();
    const target = schema(3);
    target.migrations = [{ version: 2, name: 'old upgrade', allowBlocking: true, operations: [{ type: 'dropTable', table: 'old_table', allowDataLoss: true }] }];
    expect((await h.manager.ensure('admin', target)).appliedMigrations).toEqual([]);
    expect(h.sqlite.query('SELECT version, status FROM qbxsql_sqlite_migrations').get()).toEqual({ version: 2, status: 'baseline' });
    target.migrations[0]!.name = 'changed';
    await expect(h.manager.ensure('admin', target)).rejects.toThrow('changed or removed');
  });

  test('requires both blocking gates for pending migrations', async () => {
    const h = await harness();
    await h.manager.ensure('admin', schema());
    const target = schema(2);
    target.migrations = [{ version: 2, name: 'seed', allowBlocking: true, operations: [{ type: 'sql', sql: "INSERT INTO preferences (license) VALUES ('seed')", allowDataLoss: true }] }];
    await expect(h.manager.ensure('admin', target)).rejects.toBeInstanceOf(SqliteSchemaMigrationRequiredError);
    expect(h.sqlite.query('SELECT * FROM preferences').all()).toEqual([]);
    expect((await h.manager.plan('admin', target)).actions.some((action) => !action.automatic)).toBe(true);
  });

  test('rolls back earlier DDL, data and journal changes when a migration fails', async () => {
    const h = await harness({ allowBlocking: true });
    await h.manager.ensure('admin', schema());
    const target = schema(2);
    target.tables.preferences!.columns.note = { type: 'text', nullable: true };
    target.migrations = [{ version: 2, name: 'failing batch', allowBlocking: true, operations: [
      { type: 'addColumn', table: 'preferences', column: 'note', definition: { type: 'text', nullable: true } },
      { type: 'sql', sql: "INSERT INTO preferences (license) VALUES ('abc')", allowDataLoss: true },
      { type: 'sql', sql: 'INSERT INTO missing_table VALUES (1)', allowDataLoss: true },
    ] }];
    await expect(h.manager.ensure('admin', target)).rejects.toThrow('missing_table');
    expect(h.sqlite.query('SELECT * FROM preferences').all()).toEqual([]);
    expect(h.sqlite.query('PRAGMA table_info(preferences)').all().map((row: any) => row.name)).toEqual(['license', 'theme']);
    expect(h.sqlite.query('SELECT * FROM qbxsql_sqlite_migrations').all()).toEqual([]);
    expect(h.sqlite.query('SELECT version FROM qbxsql_sqlite_registry').get()).toEqual({ version: 1 });
  });

  test('supports explicit transactional rebuilds with data conversion', async () => {
    const h = await harness({ allowBlocking: true });
    await h.manager.ensure('admin', schema());
    h.sqlite.exec("INSERT INTO preferences (license, theme) VALUES ('abc', '42')");
    const target = schema(2);
    target.tables.preferences!.columns.theme = { type: 'integer', default: 0 };
    target.migrations = [{ version: 2, name: 'convert theme', allowBlocking: true, operations: [
      { type: 'sql', sql: 'CREATE TABLE preferences_new (license TEXT PRIMARY KEY NOT NULL, theme INTEGER NOT NULL DEFAULT 0) STRICT', allowDataLoss: true },
      { type: 'sql', sql: 'INSERT INTO preferences_new SELECT license, CAST(theme AS INTEGER) FROM preferences', allowDataLoss: true },
      { type: 'dropTable', table: 'preferences', allowDataLoss: true },
      { type: 'renameTable', from: 'preferences_new', to: 'preferences' },
    ] }];
    expect((await h.manager.ensure('admin', target)).appliedMigrations).toEqual([2]);
    expect(h.sqlite.query('SELECT * FROM preferences').get()).toEqual({ license: 'abc', theme: 42 });
  });

  test('adopts existing matching tables only with an explicit baseline', async () => {
    const h = await harness();
    h.sqlite.exec("CREATE TABLE preferences (license TEXT PRIMARY KEY NOT NULL, theme TEXT NOT NULL DEFAULT 'dark') STRICT");
    h.sqlite.exec("INSERT INTO preferences (license) VALUES ('abc')");
    await expect(h.manager.ensure('admin', schema())).rejects.toBeInstanceOf(SqliteSchemaAdoptionRequiredError);
    expect((await h.manager.plan('admin', schema())).actions[0]?.kind).toBe('adoptionRequired');
    expect((await h.manager.planAdoption('admin', schema(), 1)).dryRun).toBe(true);
    expect(h.sqlite.query("SELECT name FROM sqlite_schema WHERE name LIKE 'qbxsql_%'").all()).toEqual([]);
    expect((await h.manager.adopt('admin', schema(), 1)).adoption).toBe(true);
    expect(h.sqlite.query('SELECT theme FROM preferences').get()).toEqual({ theme: 'dark' });
    await expect(h.manager.adopt('admin', schema(), 1)).rejects.toBeInstanceOf(SqliteSchemaAdoptionConflictError);
  });

  test('adopts tables whose number defaults use another notation', async () => {
    const h = await harness();
    h.sqlite.exec("CREATE TABLE accounts (id INTEGER PRIMARY KEY NOT NULL, balance REAL NOT NULL DEFAULT 0.0, level INTEGER NOT NULL DEFAULT +1, serial INTEGER NOT NULL DEFAULT 9223372036854775807, label TEXT NOT NULL DEFAULT '1.0') STRICT");
    const before = h.sqlite.query("SELECT sql FROM sqlite_schema WHERE name = 'accounts'").get();
    const target = (label: string | number): SqliteResourceSchema => ({ version: 1, tables: { accounts: { columns: {
      id: { type: 'integer', primary: true }, balance: { type: 'real', default: 0 }, level: { type: 'integer', default: 1 },
      serial: { type: 'integer', default: '9223372036854775807' }, label: { type: 'text', default: label },
    } } } });
    await expect(h.manager.adopt('bank', target(1), 0)).rejects.toBeInstanceOf(SqliteSchemaMigrationRequiredError);
    expect((await h.manager.adopt('bank', target('1.0'), 0)).actions).toEqual([]);
    expect((await h.manager.ensure('bank', target('1.0'))).actions).toEqual([]);
    expect(h.sqlite.query("SELECT sql FROM sqlite_schema WHERE name = 'accounts'").get()).toEqual(before);
  });

  test('rolls back adoption metadata when target constraints do not match', async () => {
    const h = await harness();
    h.sqlite.exec('CREATE TABLE preferences (license TEXT PRIMARY KEY, theme TEXT)');
    await expect(h.manager.adopt('admin', schema(), 1)).rejects.toBeInstanceOf(SqliteSchemaMigrationRequiredError);
    expect(h.sqlite.query("SELECT name FROM sqlite_schema WHERE name LIKE 'qbxsql_%'").all()).toEqual([]);
  });

  test('rejects nullable text and composite primary keys in ordinary rowid tables', async () => {
    for (const composite of [false, true]) {
      const h = await harness();
      const target = schema();
      target.tables.preferences!.strict = false;
      if (composite) {
        delete target.tables.preferences!.columns.license!.primary;
        target.tables.preferences!.primaryKey = ['license', 'theme'];
      }
      h.sqlite.exec(composite
        ? "CREATE TABLE preferences (license TEXT, theme TEXT NOT NULL DEFAULT 'dark', PRIMARY KEY (license, theme))"
        : "CREATE TABLE preferences (license TEXT PRIMARY KEY, theme TEXT NOT NULL DEFAULT 'dark')");
      h.sqlite.exec('INSERT INTO preferences (license) VALUES (NULL)');
      expect(h.sqlite.query('SELECT license FROM preferences').get()).toEqual({ license: null });
      const plan = await h.manager.planAdoption('admin', target, 1);
      expect(plan.actions.some((action) => action.kind === 'alterColumn' && !action.automatic)).toBe(true);
      await expect(h.manager.adopt('admin', target, 1)).rejects.toBeInstanceOf(SqliteSchemaMigrationRequiredError);
      expect(h.sqlite.query("SELECT name FROM sqlite_schema WHERE name LIKE 'qbxsql_%'").all()).toEqual([]);
    }
  });

  test('rejects nullable inline INTEGER PRIMARY KEY DESC instead of treating it as a rowid alias', async () => {
    const h = await harness();
    const target = schema();
    target.tables.preferences!.strict = false;
    target.tables.preferences!.columns.license!.type = 'integer';
    h.sqlite.exec("CREATE TABLE preferences (license INTEGER PRIMARY KEY DESC, theme TEXT NOT NULL DEFAULT 'dark')");
    h.sqlite.exec('INSERT INTO preferences (license) VALUES (NULL)');
    expect(h.sqlite.query('SELECT license FROM preferences').get()).toEqual({ license: null });
    const plan = await h.manager.planAdoption('admin', target, 1);
    expect(plan.actions.some((action) => action.kind === 'alterColumn' && !action.automatic)).toBe(true);
    await expect(h.manager.adopt('admin', target, 1)).rejects.toBeInstanceOf(SqliteSchemaMigrationRequiredError);
    expect(h.sqlite.query("SELECT name FROM sqlite_schema WHERE name LIKE 'qbxsql_%'").all()).toEqual([]);
  });

  test('adopts actual INTEGER PRIMARY KEY rowid aliases without explicit NOT NULL', async () => {
    for (const key of ['PRIMARY KEY', 'PRIMARY KEY ASC', 'PRIMARY KEY AUTOINCREMENT', 'table-level DESC']) {
      const h = await harness();
      const target = schema();
      target.tables.preferences!.strict = false;
      target.tables.preferences!.columns.license!.type = 'integer';
      target.tables.preferences!.columns.license!.autoIncrement = key.includes('AUTOINCREMENT');
      h.sqlite.exec(key === 'table-level DESC'
        ? "CREATE TABLE preferences (license INTEGER, theme TEXT NOT NULL DEFAULT 'dark', PRIMARY KEY (license DESC))"
        : `CREATE TABLE preferences (license INTEGER ${key}, theme TEXT NOT NULL DEFAULT 'dark')`);
      expect((await h.manager.planAdoption('admin', target, 1)).actions).toEqual([]);
      expect((await h.manager.adopt('admin', target, 1)).appliedActions).toEqual([]);
      h.sqlite.exec('INSERT INTO preferences (license) VALUES (NULL)');
      expect(h.sqlite.query('SELECT license FROM preferences').get()).toEqual({ license: 1 });
      expect((await h.manager.ensure('admin', target)).appliedActions).toEqual([]);
    }
  });

  test('preserves implicit STRICT and WITHOUT ROWID primary-key nullability and explicit NOT NULL', async () => {
    for (const options of ['STRICT', 'WITHOUT ROWID', 'STRICT, WITHOUT ROWID', '']) {
      const h = await harness();
      const target = schema();
      const definition = target.tables.preferences!;
      definition.strict = options.includes('STRICT');
      definition.withoutRowid = options.includes('WITHOUT ROWID');
      delete definition.columns.license!.primary;
      definition.primaryKey = ['license', 'theme'];
      h.sqlite.exec(`CREATE TABLE preferences (license TEXT${options ? '' : ' NOT NULL'}, theme TEXT NOT NULL DEFAULT 'dark', PRIMARY KEY (license, theme)) ${options}`);
      expect((await h.manager.planAdoption('admin', target, 1)).actions).toEqual([]);
      expect((await h.manager.adopt('admin', target, 1)).appliedActions).toEqual([]);
      expect(() => h.sqlite.exec('INSERT INTO preferences (license) VALUES (NULL)')).toThrow('NOT NULL');
      expect((await h.manager.ensure('admin', target)).appliedActions).toEqual([]);
    }
  });

  test('creates indexes, foreign keys, composite keys and WITHOUT ROWID idempotently', async () => {
    const h = await harness();
    const target: SqliteResourceSchema = { version: 1, tables: {
      parents: { columns: { id: { type: 'integer', primary: true, autoIncrement: true } } },
      children: { columns: { parent_id: { type: 'integer' }, slot: { type: 'integer' }, label: { type: 'text' } }, primaryKey: ['parent_id', 'slot'], withoutRowid: true,
        indexes: [{ name: 'children_label_idx', columns: ['label'], unique: true }],
        foreignKeys: [{ name: 'children_parent_fk', columns: ['parent_id'], references: { table: 'parents', columns: ['id'] }, onDelete: 'CASCADE' }] },
    } };
    await h.manager.ensure('admin', target);
    expect((await h.manager.ensure('admin', target)).appliedActions).toEqual([]);
    expect(() => h.sqlite.exec("INSERT INTO children VALUES (999, 1, 'orphan')")).toThrow('FOREIGN KEY');
    h.sqlite.exec('INSERT INTO parents DEFAULT VALUES');
    h.sqlite.exec("INSERT INTO children VALUES (1, 1, 'child')");
    h.sqlite.exec('DELETE FROM parents WHERE id=1');
    expect(h.sqlite.query('SELECT * FROM children').all()).toEqual([]);
  });

  test('requires explicit ownership release when removing table declarations', async () => {
    const h = await harness({ allowBlocking: true });
    await h.manager.ensure('admin', schema());
    await expect(h.manager.ensure('admin', { version: 2, tables: {} })).rejects.toBeInstanceOf(SqliteSchemaMigrationRequiredError);
    const next: SqliteResourceSchema = { version: 2, tables: {}, migrations: [{ version: 2, name: 'release preferences', allowBlocking: true, operations: [{ type: 'releaseTable', table: 'preferences', allowOwnershipTransfer: true }] }] };
    await h.manager.ensure('admin', next);
    expect(h.sqlite.query("SELECT name FROM sqlite_schema WHERE name='preferences'").get()).toEqual({ name: 'preferences' });
    expect((await h.manager.ensure('admin', next)).appliedActions).toEqual([]);
  });

  test('rejects temporary shadows and resumes after temporary objects are dropped', async () => {
    const h = await harness();
    await h.manager.ensure('admin', schema());
    await h.service.driver.query('CREATE TEMP TABLE preferences (license TEXT PRIMARY KEY NOT NULL, theme INTEGER NOT NULL DEFAULT 0) STRICT');
    const next = schema(2);
    next.tables.preferences!.columns.theme = { type: 'integer', default: 0 };
    await expect(h.manager.ensure('admin', next)).rejects.toThrow('temporary');
    await expect(h.manager.plan('admin', next)).rejects.toThrow('temporary');
    expect(h.sqlite.query('SELECT version FROM qbxsql_sqlite_registry').get()).toEqual({ version: 1 });
    await h.service.driver.query('DROP TABLE temp.preferences');
    expect((await h.manager.ensure('admin', schema())).appliedActions).toEqual([]);
  });

  test('rolls back raw migrations that introduce temporary objects', async () => {
    const h = await harness({ allowBlocking: true });
    await h.manager.ensure('admin', schema());
    const next = schema(2);
    next.migrations = [{ version: 2, name: 'invalid temporary migration', allowBlocking: true, operations: [
      { type: 'sql', sql: 'CREATE TABLE temp.ephemeral (id INTEGER)', allowDataLoss: true },
    ] }];
    await expect(h.manager.ensure('admin', next)).rejects.toThrow('temporary');
    expect(h.sqlite.query('SELECT version FROM qbxsql_sqlite_registry').get()).toEqual({ version: 1 });
    expect((await h.manager.ensure('admin', schema())).appliedActions).toEqual([]);
  });

  test('rejects foreign keys with missing parent tables before claiming readiness', async () => {
    const h = await harness();
    const target: SqliteResourceSchema = { version: 1, tables: {
      children: { columns: { parent_id: { type: 'integer' } }, foreignKeys: [
        { name: 'parent_fk', columns: ['parent_id'], references: { table: 'parents', columns: ['id'] } },
      ] },
    } };
    const plan = await h.manager.plan('admin', target);
    expect(plan.actions.some((action) => action.kind === 'foreignKeyTarget' && !action.automatic)).toBe(true);
    await expect(h.manager.ensure('admin', target)).rejects.toBeInstanceOf(SqliteSchemaMigrationRequiredError);
    expect(h.sqlite.query('SELECT name FROM sqlite_schema').all()).toEqual([]);
  });

  test('validates referenced unique keys even when new child tables are empty', async () => {
    const h = await harness();
    const target: SqliteResourceSchema = { version: 1, tables: {
      parents: { columns: { id: { type: 'integer' } } },
      children: { columns: { parent_id: { type: 'integer' } }, foreignKeys: [
        { name: 'parent_fk', columns: ['parent_id'], references: { table: 'parents', columns: ['id'] } },
      ] },
    } };
    await expect(h.manager.ensure('admin', target)).rejects.toThrow('foreign key mismatch');
    expect(h.sqlite.query('SELECT name FROM sqlite_schema').all()).toEqual([]);
    target.tables.parents!.columns.id!.primary = true;
    await h.manager.ensure('admin', target);
    expect(h.sqlite.query('SELECT COUNT(*) AS total FROM children').get()).toEqual({ total: 0 });
  });
});
