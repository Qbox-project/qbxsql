import { loadConfig, type PostgresSqlConfig, type QbxSqlConfig } from './config.js';
import { registerCompatibilityExports, registerMySqlUnavailableExports } from './api/compatibility.js';
import { registerPostgresExports, registerPostgresUnavailableExports } from './api/postgres.js';
import {
  registerPostgresSchemaExports,
  registerPostgresSchemaUnavailableExports,
} from './api/postgres-schema.js';
import { registerSchemaExports, registerSchemaUnavailableExports } from './api/schema.js';
import { registerSqliteExports, registerSqliteUnavailableExports } from './api/sqlite.js';
import { DatabaseService, type DatabaseStatus } from './core/database.js';
import { MySqlDriver } from './drivers/mysql.js';
import { PostgresDriver } from './drivers/postgres.js';
import { PostgresExtensionRegistry } from './postgres-extensions.js';
import { PostgresSchemaManager } from './postgres-schema/manager.js';
import { SchemaManager } from './schema/manager.js';
import { SqliteRegistry } from './sqlite/registry.js';

const resourceName =
  typeof GetCurrentResourceName === 'function' ? GetCurrentResourceName() : 'qbxsql';

function mysqlService(databaseConfig: QbxSqlConfig): DatabaseService {
  return new DatabaseService(new MySqlDriver(databaseConfig), databaseConfig);
}

function postgresService(databaseConfig: PostgresSqlConfig): DatabaseService {
  return new DatabaseService(new PostgresDriver(databaseConfig), databaseConfig);
}

interface Runtime {
  mysqlDatabase: DatabaseService | null;
  postgresDatabase: DatabaseService | null;
  postgresExtensions: PostgresExtensionRegistry | null;
  mysqlSchemaDatabase: DatabaseService | null;
  mysqlSchemas: SchemaManager | null;
  postgresSchemaDatabase: DatabaseService | null;
  postgresSchemas: PostgresSchemaManager | null;
  primaryDatabase: DatabaseService | null;
  sqlite: SqliteRegistry | null;
  errors: Partial<Record<'mysql' | 'postgres' | 'sqlite', unknown>>;
}

/**
 * Builds every service from convars. Anything this throws -- an unset or
 * malformed connection string -- must not stop the module before exports are
 * registered, or dependent resources fail with "No such export" instead of a
 * diagnosable error.
 */
function createRuntime(): Runtime {
  const config = loadConfig();
  const errors: Runtime['errors'] = {};
  const create = <T>(name: keyof Runtime['errors'], factory: () => T): T | null => {
    try { return factory(); } catch (error) { errors[name] = error; return null; }
  };
  const mysqlDatabase = config.mysql ? create('mysql', () => mysqlService(config.mysql!)) : null;
  const postgresDatabase = config.postgres ? create('postgres', () => postgresService(config.postgres!)) : null;
  const sqlite = config.sqlite ? create('sqlite', () => new SqliteRegistry(config.sqlite!, {
    resourcePath: (name) => typeof GetResourcePath === 'function' ? GetResourcePath(name) || null : null,
    ...(typeof GetResourceState === 'function' ? { resourceState: (name: string) => GetResourceState(name) } : {}),
    onLifecycle: (owner, event, status) => {
      if (typeof emit === 'function') emit(`qbxsql:sqlite:${event}`, { ...status, resource: owner });
    },
  })) : null;
  const postgresExtensions = postgresDatabase
    ? new PostgresExtensionRegistry(postgresDatabase)
    : null;
  const mysqlSchemaDatabase =
    config.mysql?.schemaConnectionString
      ? create('mysql', () => mysqlService({ ...config.mysql!, connectionString: config.mysql!.schemaConnectionString! }))
      : mysqlDatabase;
  const postgresSchemaDatabase =
    config.postgres?.schemaConnectionString
      ? create('postgres', () => postgresService({
          ...config.postgres!,
          connectionString: config.postgres!.schemaConnectionString!,
        }))
      : postgresDatabase;

  return {
    mysqlDatabase,
    postgresDatabase,
    postgresExtensions,
    mysqlSchemaDatabase,
    mysqlSchemas:
      mysqlSchemaDatabase && mysqlDatabase
        ? new SchemaManager(mysqlSchemaDatabase, {
            mode: config.schemaMode,
            allowBlocking: config.schemaAllowBlocking,
            applicationDatabase: mysqlDatabase,
            ...(config.mysql?.schemaLockTimeout !== undefined
              ? { lockTimeout: config.mysql.schemaLockTimeout }
              : {}),
            ...(config.mysql?.schemaLockAcquireTimeout !== undefined
              ? { lockAcquireTimeout: config.mysql.schemaLockAcquireTimeout }
              : {}),
          })
        : null,
    postgresSchemaDatabase,
    postgresSchemas:
      postgresSchemaDatabase && postgresDatabase
        ? new PostgresSchemaManager(postgresSchemaDatabase, {
            mode: config.schemaMode,
            allowBlocking: config.schemaAllowBlocking,
            applicationDatabase: postgresDatabase,
            extensionRegistry: postgresExtensions!,
            ...(config.postgres?.schemaLockTimeout !== undefined
              ? { lockTimeout: config.postgres.schemaLockTimeout }
              : {}),
            ...(config.postgres?.schemaLockAcquireTimeout !== undefined
              ? { lockAcquireTimeout: config.postgres.schemaLockAcquireTimeout }
              : {}),
          })
        : null,
    primaryDatabase: mysqlDatabase ?? postgresDatabase,
    sqlite,
    errors,
  };
}

let startupError: unknown = null;
let runtime: Runtime | null = null;
try {
  runtime = createRuntime();
} catch (error) {
  startupError = error;
}

const mysqlDatabase = runtime?.mysqlDatabase ?? null;
const postgresDatabase = runtime?.postgresDatabase ?? null;
const postgresExtensions = runtime?.postgresExtensions ?? null;
const mysqlSchemaDatabase = runtime?.mysqlSchemaDatabase ?? null;
const mysqlSchemas = runtime?.mysqlSchemas ?? null;
const postgresSchemaDatabase = runtime?.postgresSchemaDatabase ?? null;
const postgresSchemas = runtime?.postgresSchemas ?? null;
const primaryDatabase = runtime?.primaryDatabase ?? null;
const sqlite = runtime?.sqlite ?? null;

function statusFor(dialect?: string): unknown {
  const normalized = dialect?.trim().toLowerCase();
  if (normalized === 'sqlite') return sqlite?.statuses() ?? null;
  if (normalized === 'postgres' || normalized === 'postgresql') {
    const status = postgresDatabase?.getStatus();
    return status && postgresExtensions
      ? { ...status, extensions: postgresExtensions.cachedSummary() }
      : status ?? null;
  }
  if (normalized === 'mysql' || normalized === 'mariadb') {
    return mysqlDatabase?.getStatus() ?? null;
  }
  return primaryDatabase?.getStatus() ?? null;
}

function allStatuses() {
  return {
    mysql: mysqlDatabase?.getStatus() ?? null,
    postgresql: statusFor('postgresql'),
    sqlite: sqlite?.statuses() ?? null,
  };
}

function isConcreteOxmysqlInstalled(): boolean {
  if (
    typeof GetNumResources !== 'function' ||
    typeof GetResourceByFindIndex !== 'function'
  ) {
    return false;
  }

  for (let index = 0; index < GetNumResources(); index += 1) {
    if (GetResourceByFindIndex(index) === 'oxmysql') return true;
  }
  return false;
}

function isQbxsqlCompatibilityBridge(): boolean {
  if (!isConcreteOxmysqlInstalled() || typeof GetResourceMetadata !== 'function') return false;
  // Enhanced normalizes the manifest's explicit 'true' marker to '1'.
  const marker = GetResourceMetadata('oxmysql', 'qbxsql_bridge', 0);
  return marker === 'true' || marker === '1';
}

function isConcreteOxmysqlActive(): boolean {
  if (
    !isConcreteOxmysqlInstalled() ||
    isQbxsqlCompatibilityBridge() ||
    typeof GetResourceState !== 'function'
  ) {
    return false;
  }
  const state = GetResourceState('oxmysql');
  return state === 'started' || state === 'starting';
}

function reportOxmysqlConflict(): void {
  console.error(
    '^1[qbxsql] Inactive because oxmysql is already running. These resources share compatibility exports; enable only one database connector.^0',
  );
}

function startQbxsqlCompatibilityBridge(): void {
  if (
    !mysqlDatabase ||
    !isQbxsqlCompatibilityBridge() ||
    typeof GetResourceState !== 'function' ||
    typeof StartResource !== 'function'
  ) {
    return;
  }

  setImmediate(() => {
    if (GetResourceState('oxmysql') === 'stopped') StartResource('oxmysql');
  });
}

const services: DatabaseService[] = [
  mysqlDatabase,
  postgresDatabase,
  ...(mysqlSchemaDatabase && mysqlSchemaDatabase !== mysqlDatabase
    ? [mysqlSchemaDatabase]
    : []),
  ...(postgresSchemaDatabase && postgresSchemaDatabase !== postgresDatabase
    ? [postgresSchemaDatabase]
    : []),
].filter((entry): entry is DatabaseService => entry !== null);

let connectorStarted = false;

if (isConcreteOxmysqlActive()) {
  reportOxmysqlConflict();
  if (typeof StopResource === 'function') {
    setImmediate(() => {
      if (
        typeof GetResourceState !== 'function' ||
        ['started', 'starting'].includes(GetResourceState(resourceName))
      ) {
        StopResource(resourceName);
      }
    });
  }
} else {
  const startupReason = startupError
    ? {
        code: 'QBXSQL_STARTUP_FAILED',
        message: `qbxsql failed to start: ${
          startupError instanceof Error ? startupError.message : String(startupError)
        }`,
      }
    : undefined;
  if (startupReason) console.error(`^1[${resourceName}] ${startupReason.message}^0`);
  const backendReason = (name: keyof Runtime['errors']) => {
    const error = runtime?.errors[name];
    if (!error) return startupReason;
    const reason = { code: 'QBXSQL_STARTUP_FAILED', message: `${name} failed to start: ${error instanceof Error ? error.message : String(error)}` };
    console.error(`^1[${resourceName}] ${reason.message}^0`);
    return reason;
  };
  const mysqlReason = backendReason('mysql');
  const postgresReason = backendReason('postgres');
  const sqliteReason = backendReason('sqlite');

  const compatibilityOptions = {
    legacyProviders: true,
    oxmysqlProvider: !isQbxsqlCompatibilityBridge(),
    getStatus: statusFor,
    getStatuses: allStatuses,
    ...(mysqlReason ? { unavailableReason: mysqlReason } : {}),
  };
  if (mysqlDatabase) {
    registerCompatibilityExports(mysqlDatabase, undefined, compatibilityOptions);
  } else {
    registerMySqlUnavailableExports(undefined, compatibilityOptions);
  }
  if (mysqlSchemas) registerSchemaExports(mysqlSchemas);
  else registerSchemaUnavailableExports(undefined, mysqlReason);

  if (postgresDatabase) {
    registerPostgresExports(postgresDatabase);
  } else {
    registerPostgresUnavailableExports(undefined, postgresReason);
  }
  if (postgresSchemas) registerPostgresSchemaExports(postgresSchemas);
  else registerPostgresSchemaUnavailableExports(undefined, postgresReason);
  if (sqlite) registerSqliteExports(sqlite);
  else registerSqliteUnavailableExports(undefined, sqliteReason);

  for (const service of [mysqlDatabase, postgresDatabase]) {
    if (!service) continue;
    const label = service.driver.dialect === 'mysql' ? 'mysql' : 'postgres';
    service.onLifecycle((event, status) => {
      if (event === 'ready' || event === 'reconnected') {
        console.log(
          `[${resourceName}] ${label} ${event === 'ready' ? 'connected' : 'reconnected'} to ${status.databaseName ?? '(no database)'} on ${status.databaseVersion ?? 'unknown server'}`,
        );
      }
      if (typeof emit === 'function') {
        emit(`qbxsql:${label}:${event}`, status);
        if (service === primaryDatabase) emit(`qbxsql:${event}`, status);
      }
    });
    service.start();
  }

  startQbxsqlCompatibilityBridge();
  connectorStarted = true;

  if (typeof RegisterCommand === 'function') {
    RegisterCommand(
      'qbxsql_status',
      (source: number) => {
        if (source !== 0) return;
        console.log(`[${resourceName}] ${JSON.stringify(allStatuses())}`);
      },
      false,
    );
    RegisterCommand(
      'qbxsql_extensions',
      (source: number) => {
        if (source !== 0) return;
        if (!postgresExtensions) {
          console.log(`[${resourceName}] PostgreSQL is not configured.`);
          return;
        }
        void postgresExtensions.diagnostics().then(
          (diagnostic) => {
            console.log(
              `[${resourceName}] PostgreSQL extensions checked at ${new Date(diagnostic.checkedAt).toISOString()}`,
            );
            console.log(
              `[${resourceName}] installed: ${diagnostic.installed.map((extension) =>
                `${extension.name}@${extension.version} (${extension.schema})`).join(', ') || '(none)'}`,
            );
            for (const report of diagnostic.requirements) {
              console.log(
                `[${resourceName}] ${report.resource}: ${report.satisfied ? 'ready' : 'action required'}`,
              );
              for (const extension of report.extensions) {
                console.log(`[${resourceName}]   ${extension.state}: ${extension.message}`);
              }
            }
          },
          (error: unknown) => console.error(
            `[${resourceName}] PostgreSQL extension diagnostics failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        );
      },
      false,
    );
  }
}

if (typeof on === 'function') {
  // onResourceStarting runs before the consumer's startup scripts. The later
  // onResourceStart event is too late for top-level SQLite.ready/Schema calls.
  on('onResourceStarting', (startingResource: string) => sqlite?.startResource(startingResource));
  on('onResourceStart', (startedResource: string) => {
    sqlite?.startResource(startedResource);
    if (
      startedResource !== 'oxmysql' ||
      !isConcreteOxmysqlInstalled() ||
      isQbxsqlCompatibilityBridge()
    ) {
      return;
    }
    reportOxmysqlConflict();
    if (typeof StopResource === 'function') StopResource(resourceName);
  });

  on('onResourceStop', (stoppedResource: string) => {
    if (stoppedResource !== resourceName) {
      void sqlite?.closeResource(stoppedResource).catch((error: unknown) => console.error('[qbxsql] SQLite shutdown failed', error));
    }
    if (stoppedResource === resourceName) {
      if (connectorStarted) void Promise.allSettled([...services.map((service) => service.close()), ...(sqlite ? [sqlite.close()] : [])]);
      if (isConcreteOxmysqlInstalled() && !isQbxsqlCompatibilityBridge()) {
        reportOxmysqlConflict();
      }
      if (connectorStarted) {
        // CFX caches an export closure in the calling resource under the name it
        // referenced, and only invalidates that cache when a resource of that
        // name stops. Consumers holding exports.oxmysql/mysql-async/ghmattimysql
        // closures keep pointing at functions that no longer exist.
        console.warn(
          `^3[${resourceName}] Stopped. Resources that already called exports.oxmysql, exports['mysql-async'], or exports.ghmattimysql keep a stale cached reference and must be restarted too; restarting the server is the reliable option.^0`,
        );
      }
    }
  });
}

// Preserve the historical exports for embedders while exposing both explicit lanes.
const database = primaryDatabase;
const schemaDatabase = mysqlSchemaDatabase;
const schemas = mysqlSchemas;

export {
  database,
  mysqlDatabase,
  mysqlSchemaDatabase,
  mysqlSchemas,
  postgresDatabase,
  postgresExtensions,
  postgresSchemaDatabase,
  postgresSchemas,
  schemaDatabase,
  schemas,
  sqlite,
};
