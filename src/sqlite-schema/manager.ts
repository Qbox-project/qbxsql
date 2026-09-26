import type { SchemaMode } from '../config.js';
import type { DatabaseService } from '../core/database.js';
import type { DatabaseConnection } from '../core/types.js';
import { stableChecksum } from '../schema/validate.js';
import { introspectSqliteDatabase } from './introspect.js';
import { planSqliteSchema, sqliteAction } from './planner.js';
import { quoteSqliteIdentifier, sqliteMigrationSql } from './sql.js';
import type {
  ActualSqliteTable, SqliteMigrationDefinition, SqliteMigrationOperation,
  SqliteResourceSchema, SqliteSchemaAction, SqliteSchemaAdoptionResult,
  SqliteSchemaEnsureResult, SqliteSchemaPlan,
} from './types.js';
import { sqliteSchemaChecksum, validateSqliteSchema } from './validate.js';

type Row = Record<string, unknown>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value as Row[] : [];
const metadataNames = ['qbxsql_sqlite_owner', 'qbxsql_sqlite_registry', 'qbxsql_sqlite_migrations'];

interface Registry {
  version: number;
  checksum: string;
  tables: string[];
}

interface State {
  metadata: boolean;
  registry: Registry | null;
  migrations: Map<number, string>;
}

export interface SqliteSchemaManagerOptions {
  mode?: SchemaMode;
  allowBlocking?: boolean;
}

export class SqliteSchemaMigrationRequiredError extends Error {
  public readonly code = 'QBXSQL_SQLITE_SCHEMA_MIGRATION_REQUIRED';
  public constructor(public readonly plan: SqliteSchemaPlan) {
    super(`SQLite schema for '${plan.resource}' requires explicit migrations: ${plan.actions.filter((action) => !action.automatic).map((action) => action.reason).join('; ')}`);
    this.name = 'SqliteSchemaMigrationRequiredError';
  }
}

export class SqliteSchemaPendingChangesError extends Error {
  public readonly code = 'QBXSQL_SQLITE_SCHEMA_PENDING_CHANGES';
  public constructor(public readonly result: SqliteSchemaEnsureResult) {
    super(`Schema mode is 'plan'; SQLite schema '${result.resource}' was not changed.`);
    this.name = 'SqliteSchemaPendingChangesError';
  }
}

export class SqliteSchemaDisabledError extends Error {
  public readonly code = 'QBXSQL_SQLITE_SCHEMA_DISABLED';
  public constructor(resource: string) {
    super(`SQLite schema management is disabled; cannot ensure '${resource}'.`);
    this.name = 'SqliteSchemaDisabledError';
  }
}

export class SqliteSchemaAdoptionRequiredError extends Error {
  public readonly code = 'QBXSQL_SQLITE_SCHEMA_ADOPTION_REQUIRED';
  public constructor(resource: string, tables: string[]) {
    super(`SQLite schema '${resource}' contains unmanaged tables (${tables.join(', ')}). Use SQLite.Schema.planAdoption/adopt with an explicit baseline.`);
    this.name = 'SqliteSchemaAdoptionRequiredError';
  }
}

export class SqliteSchemaAdoptionConflictError extends Error {
  public readonly code = 'QBXSQL_SQLITE_SCHEMA_ADOPTION_CONFLICT';
  public constructor(message: string) {
    super(message);
    this.name = 'SqliteSchemaAdoptionConflictError';
  }
}

function validateResource(resource: string): void {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(resource)) throw new Error(`Invalid SQLite schema resource '${resource}'.`);
}

function operationTables(operation: SqliteMigrationOperation): string[] {
  if (operation.type === 'renameTable') return [operation.from, operation.to];
  return 'table' in operation ? [operation.table] : [];
}

/** Metadata and DDL commit together, so an interrupted ensure never replays partial migrations. */
export class SqliteSchemaManager {
  private readonly mode: SchemaMode;
  private readonly allowBlocking: boolean;

  public constructor(private readonly database: DatabaseService, options: SqliteSchemaManagerOptions = {}) {
    this.mode = options.mode ?? 'auto';
    this.allowBlocking = options.allowBlocking ?? false;
  }

  public async plan(resource: string, input: SqliteResourceSchema): Promise<SqliteSchemaEnsureResult> {
    validateResource(resource);
    const schema = validateSqliteSchema(input);
    return this.session(false, async (connection) => this.buildPlan(connection, resource, schema));
  }

  public async ensure(resource: string, input: SqliteResourceSchema): Promise<SqliteSchemaEnsureResult> {
    validateResource(resource);
    const schema = validateSqliteSchema(input);
    if (this.mode === 'off') throw new SqliteSchemaDisabledError(resource);
    if (this.mode === 'plan') throw new SqliteSchemaPendingChangesError(await this.plan(resource, schema));
    return this.session(true, (connection) => this.apply(connection, resource, schema));
  }

  public async planAdoption(resource: string, input: SqliteResourceSchema, baselineVersion: number): Promise<SqliteSchemaAdoptionResult> {
    validateResource(resource);
    const schema = validateSqliteSchema(input);
    this.validateBaseline(schema, baselineVersion);
    return this.session(false, async (connection) => ({
      ...await this.buildPlan(connection, resource, schema, baselineVersion), adoption: true, baselineVersion,
    }));
  }

  public async adopt(resource: string, input: SqliteResourceSchema, baselineVersion: number): Promise<SqliteSchemaAdoptionResult> {
    validateResource(resource);
    const schema = validateSqliteSchema(input);
    this.validateBaseline(schema, baselineVersion);
    if (this.mode === 'off') throw new SqliteSchemaDisabledError(resource);
    if (this.mode === 'plan') throw new SqliteSchemaPendingChangesError(await this.planAdoption(resource, schema, baselineVersion));
    return this.session(true, async (connection) => ({
      ...await this.apply(connection, resource, schema, baselineVersion), adoption: true, baselineVersion,
    }));
  }

  private async session<T>(commit: boolean, work: (connection: DatabaseConnection) => Promise<T>): Promise<T> {
    await this.database.awaitConnection();
    const connection = await this.database.driver.acquire();
    let active = false;
    try {
      await connection.beginTransaction();
      active = true;
      await this.assertNoTemporaryObjects(connection);
      const result = await work(connection);
      await this.assertNoTemporaryObjects(connection);
      if (commit) await connection.commit();
      else await connection.rollback();
      active = false;
      return result;
    } catch (error) {
      if (active) {
        try { await connection.rollback(); } catch { connection.destroy(); }
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  private async assertNoTemporaryObjects(connection: DatabaseConnection): Promise<void> {
    // SQLite resolves unqualified table/index names in temp before main. A
    // shadow could make introspection or DDL verify an ephemeral object while
    // journaling a persistent schema as ready. Also reject objects introduced
    // by raw migration SQL before committing. Ignore SQLite's own temp indexes
    // and sqlite_sequence, which can remain after the last temp table is gone.
    const temporary = rows((await connection.query("SELECT name FROM sqlite_temp_schema WHERE type IN ('table', 'view', 'index', 'trigger') AND substr(lower(name), 1, 7) <> 'sqlite_' LIMIT 1")).rows);
    if (temporary.length > 0) {
      throw Object.assign(new Error('SQLite schema provisioning requires no temporary tables, views, indexes or triggers on its connection; drop temporary objects before provisioning.'), { code: 'QBXSQL_SQLITE_SCHEMA_TEMP_OBJECTS' });
    }
  }

  private async state(connection: DatabaseConnection, resource: string): Promise<State> {
    const present = rows((await connection.query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('qbxsql_sqlite_owner', 'qbxsql_sqlite_registry', 'qbxsql_sqlite_migrations')")).rows);
    if (present.length === 0) return { metadata: false, registry: null, migrations: new Map() };
    if (present.length !== metadataNames.length) throw new Error('SQLite schema metadata is incomplete; restore it before provisioning.');
    const owner = rows((await connection.query('SELECT resource_name AS resource FROM qbxsql_sqlite_owner WHERE id = 1')).rows)[0];
    if (!owner || owner.resource !== resource) {
      throw new SqliteSchemaAdoptionConflictError(owner ? `SQLite database is owned by '${String(owner.resource)}', not '${resource}'.` : 'SQLite database ownership metadata is missing.');
    }
    const records = rows((await connection.query('SELECT resource_name AS resource, version, checksum, tables_json AS tables FROM qbxsql_sqlite_registry')).rows);
    if (records.some((record) => record.resource !== resource)) throw new SqliteSchemaAdoptionConflictError('SQLite schema registry contains a different resource owner.');
    const record = records[0];
    const registry: Registry | null = record ? { version: Number(record.version), checksum: String(record.checksum), tables: JSON.parse(String(record.tables)) as string[] } : null;
    const migrations = new Map(rows((await connection.query('SELECT version, checksum FROM qbxsql_sqlite_migrations')).rows).map((migration) => [Number(migration.version), String(migration.checksum)]));
    return { metadata: true, registry, migrations };
  }

  private async createMetadata(connection: DatabaseConnection, resource: string): Promise<void> {
    await connection.query('CREATE TABLE qbxsql_sqlite_owner (id INTEGER PRIMARY KEY CHECK (id = 1), resource_name TEXT NOT NULL) STRICT');
    await connection.query('INSERT INTO qbxsql_sqlite_owner (id, resource_name) VALUES (1, ?)', [resource]);
    await connection.query('CREATE TABLE qbxsql_sqlite_registry (resource_name TEXT PRIMARY KEY NOT NULL, version INTEGER NOT NULL, checksum TEXT NOT NULL, tables_json TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT');
    await connection.query("CREATE TABLE qbxsql_sqlite_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('applied', 'baseline')), applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT");
  }

  private validateBaseline(schema: SqliteResourceSchema, baselineVersion: number): void {
    if (!Number.isSafeInteger(baselineVersion) || baselineVersion < 0 || baselineVersion > schema.version) {
      throw new Error(`SQLite adoption baseline must be an integer from 0 through ${schema.version}.`);
    }
  }

  private pending(schema: SqliteResourceSchema, state: State, baseline?: number): SqliteMigrationDefinition[] {
    const version = baseline ?? state.registry?.version ?? schema.version;
    return (schema.migrations ?? []).filter((migration) => migration.version > version).sort((left, right) => left.version - right.version);
  }

  private verifyState(resource: string, schema: SqliteResourceSchema, state: State, baseline?: number): void {
    if (baseline !== undefined && state.registry) throw new SqliteSchemaAdoptionConflictError(`SQLite schema '${resource}' is already registered and cannot be adopted.`);
    if (state.registry && state.registry.version > schema.version) throw new Error(`Refusing to downgrade SQLite schema '${resource}' from ${state.registry.version} to ${schema.version}.`);
    const declared = new Map((schema.migrations ?? []).map((migration) => [migration.version, migration]));
    for (const [version, checksum] of state.migrations) {
      const declaration = declared.get(version);
      if (!declaration || stableChecksum(declaration) !== checksum) throw new Error(`SQLite migration ${version} was changed or removed after it was recorded.`);
    }
    for (const migration of schema.migrations ?? []) {
      if (state.registry && migration.version <= state.registry.version && !state.migrations.has(migration.version)) {
        throw new Error(`SQLite migration ${migration.version} was introduced below the recorded schema version; add a new version instead.`);
      }
    }
  }

  private migrationActions(migrations: SqliteMigrationDefinition[]): SqliteSchemaAction[] {
    return migrations.flatMap((migration) => migration.operations.map((operation) => {
      // Every SQLite migration reserves the writer. Both developer and operator
      // explicitly opt into versioned changes that can rewrite existing data.
      const automatic = migration.allowBlocking === true && this.allowBlocking;
      const action = sqliteAction(`migration:${operation.type}`, sqliteMigrationSql(operation) ?? `-- Release ownership of ${'table' in operation ? operation.table : ''}`, automatic ? `Migration ${migration.version} (${migration.name}).` : `Migration ${migration.version} (${migration.name}) requires allowBlocking=true and qbxsql_schema_allow_blocking=true.`, automatic, operationTables(operation)[0]);
      action.dataSafe = operation.type !== 'sql' && operation.type !== 'dropTable' && operation.type !== 'dropColumn';
      action.safe = action.dataSafe;
      action.risk = action.dataSafe ? 'medium' : 'high';
      return action;
    }));
  }

  private ownershipActions(resource: string, schema: SqliteResourceSchema, state: State, actual: Map<string, ActualSqliteTable>, migrations: SqliteMigrationDefinition[], adopting: boolean): SqliteSchemaAction[] {
    const actions: SqliteSchemaAction[] = [];
    if (!adopting) {
      const owned = new Set(state.registry?.tables ?? []);
      const unmanaged = state.registry
        ? Object.keys(schema.tables).filter((table) => actual.has(table) && !owned.has(table))
        : [...actual.keys()];
      if (unmanaged.length > 0) actions.push(sqliteAction('adoptionRequired', '-- Use SQLite.Schema.planAdoption/adopt with an explicit baseline.', `Existing unmanaged SQLite tables need explicit adoption: ${unmanaged.join(', ')}.`, false));
    }
    const removed = (state.registry?.tables ?? []).filter((table) => !Object.hasOwn(schema.tables, table));
    const explicitlyReleased = new Set(migrations.flatMap((migration) => migration.operations.flatMap((operation) => operation.type === 'dropTable' || operation.type === 'releaseTable' ? [operation.table] : operation.type === 'renameTable' ? [operation.from] : [])));
    // Raw migrations can deliberately rebuild/rename/drop tables. Their final
    // state is checked after execution before any ownership metadata changes.
    const hasRaw = migrations.some((migration) => migration.operations.some((operation) => operation.type === 'sql'));
    for (const table of removed) if (!explicitlyReleased.has(table) && !hasRaw) actions.push(sqliteAction('releaseTable', `-- Explicitly drop, rename or release '${table}' in a versioned migration.`, `Schema '${resource}' removed owned table '${table}' without an ownership transition.`, false, table));
    return actions;
  }

  private async buildPlan(connection: DatabaseConnection, resource: string, schema: SqliteResourceSchema, baseline?: number): Promise<SqliteSchemaEnsureResult> {
    const state = await this.state(connection, resource);
    this.verifyState(resource, schema, state, baseline);
    const actual = await introspectSqliteDatabase(connection);
    const migrations = this.pending(schema, state, baseline);
    const plan = planSqliteSchema(resource, schema, actual);
    const warnings = [...plan.warnings];
    if (migrations.length > 0) warnings.push('Pending migrations have not run; drift actions describe the current database and may overlap changes those migrations will make.');
    if (state.registry && state.registry.version === schema.version && state.registry.checksum !== sqliteSchemaChecksum(schema)) warnings.push('Schema declaration changed without a version bump; only safe additions can be applied automatically.');
    return {
      ...plan, actions: [...this.ownershipActions(resource, schema, state, actual, migrations, baseline !== undefined), ...this.migrationActions(migrations), ...plan.actions], warnings,
      checksum: sqliteSchemaChecksum(schema), dryRun: true, appliedActions: [], appliedMigrations: [],
    };
  }

  private assertAutomatic(plan: SqliteSchemaPlan): void {
    if (plan.actions.some((action) => !action.automatic)) throw new SqliteSchemaMigrationRequiredError(plan);
  }

  private async apply(connection: DatabaseConnection, resource: string, schema: SqliteResourceSchema, baseline?: number): Promise<SqliteSchemaEnsureResult> {
    const state = await this.state(connection, resource);
    this.verifyState(resource, schema, state, baseline);
    const actual = await introspectSqliteDatabase(connection);
    const migrations = this.pending(schema, state, baseline);
    const ownership = this.ownershipActions(resource, schema, state, actual, migrations, baseline !== undefined);
    if (ownership.some((action) => action.kind === 'adoptionRequired')) {
      const owned = new Set(state.registry?.tables ?? []);
      throw new SqliteSchemaAdoptionRequiredError(resource, [...actual.keys()].filter((name) => !owned.has(name)));
    }
    this.assertAutomatic({ resource, version: schema.version, actions: [...ownership, ...this.migrationActions(migrations)], warnings: [] });
    if (!state.metadata) await this.createMetadata(connection, resource);
    const appliedActions: string[] = [];
    const appliedMigrations: number[] = [];
    for (const migration of migrations) {
      for (const operation of migration.operations) {
        const sql = sqliteMigrationSql(operation);
        if (sql !== null) {
          await connection.query(sql);
          appliedActions.push(sql);
        }
      }
      await this.recordMigration(connection, migration, 'applied');
      appliedMigrations.push(migration.version);
    }
    const afterMigrations = await introspectSqliteDatabase(connection);
    // Removing a declaration through raw SQL must actually remove its old table;
    // keeping it requires the structured releaseTable operation.
    const released = new Set(migrations.flatMap((migration) => migration.operations.flatMap((operation) => operation.type === 'releaseTable' ? [operation.table] : [])));
    for (const table of state.registry?.tables ?? []) {
      if (!Object.hasOwn(schema.tables, table) && afterMigrations.has(table) && !released.has(table)) {
        throw new Error(`SQLite table '${table}' still exists after its declaration was removed; explicitly release or drop it.`);
      }
    }
    const plan = planSqliteSchema(resource, schema, afterMigrations);
    this.assertAutomatic(plan);
    for (const action of plan.actions) {
      await connection.query(action.sql);
      appliedActions.push(action.sql);
    }
    const remaining = planSqliteSchema(resource, schema, await introspectSqliteDatabase(connection));
    if (remaining.actions.length > 0) throw new SqliteSchemaMigrationRequiredError(remaining);
    // foreign_key_check inspects rows and misses a nonexistent parent when a
    // child is empty. Compiling INSERT validates parent tables/unique keys
    // without executing it or changing any application data.
    for (const [table, definition] of Object.entries(schema.tables)) {
      if (definition.foreignKeys?.length) {
        await connection.query(`EXPLAIN INSERT INTO ${quoteSqliteIdentifier(table)} DEFAULT VALUES`);
      }
    }
    const violations = rows((await connection.query('PRAGMA foreign_key_check')).rows);
    if (violations.length > 0) throw new Error(`SQLite schema '${resource}' failed foreign_key_check (${violations.length} violation(s)).`);
    // Fresh databases use the declared target directly. Preserve historical
    // migration checksums as baselines instead of replaying old upgrades.
    if (!state.registry) {
      const baselineVersion = baseline ?? schema.version;
      for (const migration of schema.migrations ?? []) {
        if (migration.version <= baselineVersion) await this.recordMigration(connection, migration, 'baseline');
      }
    }
    const checksum = sqliteSchemaChecksum(schema);
    await connection.query('INSERT INTO qbxsql_sqlite_registry (resource_name, version, checksum, tables_json) VALUES (?, ?, ?, ?) ON CONFLICT (resource_name) DO UPDATE SET version = excluded.version, checksum = excluded.checksum, tables_json = excluded.tables_json, updated_at = CURRENT_TIMESTAMP', [resource, schema.version, checksum, JSON.stringify(Object.keys(schema.tables).sort())]);
    const warnings = [...plan.warnings];
    if (state.registry && state.registry.version === schema.version && state.registry.checksum !== checksum) warnings.push('Schema declaration changed without a version bump; safe additions were reconciled.');
    return { ...plan, warnings, checksum, dryRun: false, appliedActions, appliedMigrations };
  }

  private async recordMigration(connection: DatabaseConnection, migration: SqliteMigrationDefinition, status: 'applied' | 'baseline'): Promise<void> {
    await connection.query('INSERT INTO qbxsql_sqlite_migrations (version, name, checksum, status) VALUES (?, ?, ?, ?)', [migration.version, migration.name, stableChecksum(migration), status]);
  }
}
