import { stableChecksum } from '../schema/validate.js';
import type {
  SqliteColumnDefinition, SqliteForeignKeyDefinition, SqliteIndexDefinition,
  SqliteMigrationOperation, SqliteResourceSchema, SqliteTableDefinition,
} from './types.js';

export function sqliteIdentifier(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(value)) {
    throw new Error(`Invalid SQLite identifier '${String(value)}'.`);
  }
  if (/^(?:sqlite_|_?qbxsql_)/i.test(value)) {
    throw new Error(`SQLite identifier '${value}' uses a reserved metadata prefix.`);
  }
}

function object(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
}

function fields(value: object, allowed: string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${label} has unsupported field '${key}'.`);
  }
}

function flag(value: unknown, label: string): void {
  if (value !== undefined && typeof value !== 'boolean') throw new Error(`${label} must be a boolean.`);
}

function names(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${label} requires a nonempty array.`);
  value.forEach(sqliteIdentifier);
  if (new Set(value.map((name) => String(name).toLowerCase())).size !== value.length) {
    throw new Error(`${label} contains duplicate identifiers.`);
  }
}

function column(value: SqliteColumnDefinition): void {
  object(value, 'SQLite column');
  fields(value, ['type', 'nullable', 'primary', 'autoIncrement', 'default', 'defaultExpression'], 'SQLite column');
  if (typeof value.type !== 'string' || !['integer', 'real', 'text', 'blob', 'any'].includes(value.type.toLowerCase())) {
    throw new Error(`Unsupported SQLite type '${String(value.type)}'; use integer, real, text, blob or any.`);
  }
  value.type = value.type.toLowerCase() as SqliteColumnDefinition['type'];
  for (const key of ['nullable', 'primary', 'autoIncrement'] as const) flag(value[key], `Column ${key}`);
  if (value.primary && value.nullable) throw new Error('SQLite primary keys cannot be nullable.');
  if (value.autoIncrement && (value.type !== 'integer' || !value.primary)) {
    throw new Error('SQLite autoIncrement requires an integer column with primary=true.');
  }
  if (value.default !== undefined) {
    if (value.default !== null && !['string', 'number', 'boolean'].includes(typeof value.default)) throw new Error('SQLite defaults must be scalar literals.');
    if (typeof value.default === 'number' && !Number.isFinite(value.default)) throw new Error('SQLite numeric defaults must be finite.');
    if (typeof value.default === 'number' && Number.isInteger(value.default) && !Number.isSafeInteger(value.default)) {
      throw new Error('SQLite integer defaults must be safely representable; use a decimal string for an exact large integer default.');
    }
    if (value.default === null && value.nullable !== true) throw new Error('A NULL default requires nullable=true.');
    if (value.defaultExpression !== undefined) throw new Error('Use either default or defaultExpression.');
  }
  if (value.defaultExpression !== undefined && !['CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME'].includes(value.defaultExpression)) {
    throw new Error('Unsupported SQLite defaultExpression.');
  }
  if (value.autoIncrement && (value.default !== undefined || value.defaultExpression !== undefined)) throw new Error('SQLite autoIncrement cannot have a default.');
}

function index(value: SqliteIndexDefinition): void {
  object(value, 'SQLite index');
  fields(value, ['name', 'columns', 'unique'], 'SQLite index');
  sqliteIdentifier(value.name);
  names(value.columns, 'SQLite index columns');
  flag(value.unique, 'SQLite index unique');
}

function foreignKey(value: SqliteForeignKeyDefinition): void {
  object(value, 'SQLite foreign key');
  fields(value, ['name', 'columns', 'references', 'onDelete', 'onUpdate'], 'SQLite foreign key');
  sqliteIdentifier(value.name);
  names(value.columns, 'SQLite foreign key columns');
  object(value.references, 'SQLite foreign key references');
  fields(value.references, ['table', 'columns'], 'SQLite foreign key references');
  sqliteIdentifier(value.references.table);
  names(value.references.columns, 'SQLite referenced columns');
  if (value.columns.length !== value.references.columns.length) throw new Error('SQLite foreign key column counts must match.');
  for (const key of ['onDelete', 'onUpdate'] as const) {
    if (value[key] === undefined) continue;
    const action = String(value[key]).toUpperCase();
    if (!['RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT', 'NO ACTION'].includes(action)) throw new Error(`SQLite ${key} has an invalid referential action.`);
    value[key] = action as NonNullable<SqliteForeignKeyDefinition[typeof key]>;
  }
}

export function sqlitePrimaryKey(table: SqliteTableDefinition): string[] {
  return table.primaryKey ?? Object.entries(table.columns).filter(([, definition]) => definition.primary).map(([name]) => name);
}

function table(name: string, value: SqliteTableDefinition, allIndexes: Set<string>): void {
  sqliteIdentifier(name);
  object(value, 'SQLite table');
  fields(value, ['columns', 'primaryKey', 'indexes', 'foreignKeys', 'strict', 'withoutRowid'], 'SQLite table');
  object(value.columns, 'SQLite columns');
  if (Object.keys(value.columns).length === 0) throw new Error(`SQLite table '${name}' needs columns.`);
  names(Object.keys(value.columns), 'SQLite column names');
  for (const [name, definition] of Object.entries(value.columns)) { sqliteIdentifier(name); column(definition); }
  flag(value.strict, 'SQLite strict');
  flag(value.withoutRowid, 'SQLite withoutRowid');
  if (value.primaryKey !== undefined) {
    names(value.primaryKey, 'SQLite primaryKey');
    if (Object.values(value.columns).some((definition) => definition.primary)) throw new Error('Use primaryKey or primary=true, not both.');
  }
  const primary = sqlitePrimaryKey(value);
  if (value.withoutRowid && primary.length === 0) throw new Error('WITHOUT ROWID requires a primary key.');
  for (const name of primary) if (!value.columns[name]) throw new Error(`Unknown primary key column '${name}'.`);
  if (Object.values(value.columns).some((definition) => definition.autoIncrement) && (primary.length !== 1 || value.withoutRowid)) {
    throw new Error('SQLite autoIncrement requires a single primary key and a rowid table.');
  }
  for (const key of ['indexes', 'foreignKeys'] as const) {
    if (value[key] !== undefined && !Array.isArray(value[key])) throw new Error(`SQLite ${key} must be an array.`);
  }
  for (const definition of value.indexes ?? []) {
    index(definition);
    const folded = definition.name.toLowerCase();
    if (allIndexes.has(folded)) throw new Error(`Duplicate SQLite index name '${definition.name}'.`);
    allIndexes.add(folded);
    for (const name of definition.columns) if (!value.columns[name]) throw new Error(`Unknown index column '${name}'.`);
  }
  const constraintNames = new Set<string>();
  for (const definition of value.foreignKeys ?? []) {
    foreignKey(definition);
    if (constraintNames.has(definition.name.toLowerCase())) throw new Error(`Duplicate foreign key name '${definition.name}'.`);
    constraintNames.add(definition.name.toLowerCase());
    for (const name of definition.columns) {
      if (!value.columns[name]) throw new Error(`Unknown foreign key column '${name}'.`);
      if ((definition.onDelete === 'SET NULL' || definition.onUpdate === 'SET NULL') && value.columns[name]!.nullable !== true) {
        throw new Error(`SET NULL requires nullable=true for '${name}'.`);
      }
    }
  }
}

function operation(value: SqliteMigrationOperation): void {
  object(value, 'SQLite migration operation');
  switch (value.type) {
    case 'renameTable': fields(value, ['type', 'from', 'to'], 'renameTable'); sqliteIdentifier(value.from); sqliteIdentifier(value.to); break;
    case 'renameColumn': fields(value, ['type', 'table', 'from', 'to'], 'renameColumn'); sqliteIdentifier(value.table); sqliteIdentifier(value.from); sqliteIdentifier(value.to); break;
    case 'dropTable': fields(value, ['type', 'table', 'allowDataLoss'], 'dropTable'); sqliteIdentifier(value.table); if (value.allowDataLoss !== true) throw new Error('dropTable requires allowDataLoss=true.'); break;
    case 'dropColumn': fields(value, ['type', 'table', 'column', 'allowDataLoss'], 'dropColumn'); sqliteIdentifier(value.table); sqliteIdentifier(value.column); if (value.allowDataLoss !== true) throw new Error('dropColumn requires allowDataLoss=true.'); break;
    case 'addColumn': fields(value, ['type', 'table', 'column', 'definition'], 'addColumn'); sqliteIdentifier(value.table); sqliteIdentifier(value.column); column(value.definition); if (value.definition.primary || value.definition.autoIncrement) throw new Error('SQLite ADD COLUMN cannot add a primary key.'); break;
    case 'addIndex': fields(value, ['type', 'table', 'definition'], 'addIndex'); sqliteIdentifier(value.table); index(value.definition); break;
    case 'dropIndex': fields(value, ['type', 'table', 'index'], 'dropIndex'); sqliteIdentifier(value.table); sqliteIdentifier(value.index); break;
    case 'releaseTable': fields(value, ['type', 'table', 'allowOwnershipTransfer'], 'releaseTable'); sqliteIdentifier(value.table); if (value.allowOwnershipTransfer !== true) throw new Error('releaseTable requires allowOwnershipTransfer=true.'); break;
    case 'sql':
      fields(value, ['type', 'sql', 'allowDataLoss'], 'sql');
      if (value.allowDataLoss !== true) throw new Error('Raw SQLite SQL requires allowDataLoss=true.');
      if (typeof value.sql !== 'string' || !value.sql.trim()) throw new Error('Raw SQLite SQL cannot be empty.');
      if (/(?:_?qbxsql_|sqlite_(?:schema|master))/i.test(value.sql)) throw new Error('Raw SQLite migrations may not reference metadata.');
      if (!/^\s*(?:CREATE\s+(?:TABLE|INDEX|UNIQUE\s+INDEX)|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX)|INSERT\b|UPDATE\b|DELETE\b|WITH\b)/i.test(value.sql)) {
        throw new Error('Raw SQLite migrations support transactional table/index DDL and data statements only.');
      }
      break;
    default: throw new Error(`Unsupported SQLite migration operation '${String((value as { type: unknown }).type)}'.`);
  }
}

export function validateSqliteSchema(input: SqliteResourceSchema): SqliteResourceSchema {
  object(input, 'SQLite schema');
  // Detach the caller's object before normalizing type/action casing.
  const value = structuredClone(input);
  fields(value, ['version', 'tables', 'migrations'], 'SQLite schema');
  if (!Number.isSafeInteger(value.version) || value.version < 1) throw new Error('SQLite schema version must be a positive integer.');
  object(value.tables, 'SQLite schema tables');
  if (Object.keys(value.tables).length > 0) names(Object.keys(value.tables), 'SQLite table names');
  const allIndexes = new Set<string>(Object.keys(value.tables).map((name) => name.toLowerCase()));
  for (const [name, definition] of Object.entries(value.tables)) table(name, definition, allIndexes);
  if (value.migrations !== undefined && !Array.isArray(value.migrations)) throw new Error('SQLite migrations must be an array.');
  const versions = new Set<number>();
  for (const migration of value.migrations ?? []) {
    object(migration, 'SQLite migration');
    fields(migration, ['version', 'name', 'operations', 'allowBlocking'], 'SQLite migration');
    if (!Number.isSafeInteger(migration.version) || migration.version < 1 || migration.version > value.version) throw new Error('SQLite migration version must be between 1 and the schema version.');
    if (versions.has(migration.version)) throw new Error(`Duplicate SQLite migration version ${migration.version}.`);
    versions.add(migration.version);
    if (typeof migration.name !== 'string' || !migration.name.trim()) throw new Error('SQLite migration requires a name.');
    flag(migration.allowBlocking, 'SQLite migration allowBlocking');
    if (!Array.isArray(migration.operations) || migration.operations.length === 0) throw new Error('SQLite migration needs operations.');
    migration.operations.forEach(operation);
  }
  return value;
}

export function sqliteSchemaChecksum(schema: SqliteResourceSchema): string {
  return stableChecksum(schema);
}
