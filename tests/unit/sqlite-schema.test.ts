import { describe, expect, test } from 'bun:test';
import { planSqliteSchema } from '../../src/sqlite-schema/planner.js';
import { createSqliteTableSql, sqliteMigrationSql } from '../../src/sqlite-schema/sql.js';
import type { ActualSqliteTable, SqliteColumnDefinition, SqliteResourceSchema } from '../../src/sqlite-schema/types.js';
import { sqliteSchemaChecksum, validateSqliteSchema } from '../../src/sqlite-schema/validate.js';

function schema(): SqliteResourceSchema {
  return { version: 1, tables: { preferences: { columns: {
    license: { type: 'text', primary: true }, theme: { type: 'text', default: 'dark' },
  } } } };
}

function actual(): Map<string, ActualSqliteTable> {
  return new Map([['preferences', {
    name: 'preferences', sql: 'CREATE TABLE preferences (license TEXT PRIMARY KEY NOT NULL, theme TEXT NOT NULL DEFAULT \'dark\') STRICT',
    columns: new Map([
      ['license', { name: 'license', type: 'TEXT', nullable: false, defaultExpression: null, primaryPosition: 1, hidden: 0 }],
      ['theme', { name: 'theme', type: 'TEXT', nullable: false, defaultExpression: "'dark'", primaryPosition: 0, hidden: 0 }],
    ]), indexes: new Map(), foreignKeys: [], primaryKey: ['license'], strict: true, withoutRowid: false, autoIncrement: false,
  }]]);
}

describe('SQLite declarative schemas', () => {
  test('validates native types without mutating the caller', () => {
    const input = schema();
    (input.tables.preferences!.columns.theme as any).type = 'TEXT';
    expect(validateSqliteSchema(input).tables.preferences!.columns.theme!.type).toBe('text');
    expect(String(input.tables.preferences!.columns.theme!.type)).toBe('TEXT');
    expect(sqliteSchemaChecksum(validateSqliteSchema(input))).toBe(sqliteSchemaChecksum(schema()));
  });

  test('quotes string defaults and enables STRICT by default', () => {
    const input = schema();
    input.tables.preferences!.columns.theme!.default = "player's theme";
    expect(createSqliteTableSql('preferences', input.tables.preferences!)).toBe('CREATE TABLE "preferences" ("license" TEXT PRIMARY KEY NOT NULL, "theme" TEXT NOT NULL DEFAULT \'player\'\'s theme\') STRICT');
  });

  test('rejects unsafe integer defaults while preserving exact decimal strings', () => {
    const input = schema();
    input.tables.preferences!.columns.counter = { type: 'integer', default: 9_007_199_254_740_992 };
    expect(() => validateSqliteSchema(input)).toThrow('safely representable');
    input.tables.preferences!.columns.counter!.default = '9223372036854775807';
    const validated = validateSqliteSchema(input);
    expect(createSqliteTableSql('preferences', validated.tables.preferences!)).toContain("INTEGER NOT NULL DEFAULT '9223372036854775807'");
  });

  test('rejects other dialect fields, reserved names and malformed identifiers', () => {
    const input = schema() as any;
    input.tables.preferences.columns.theme.type = 'varchar';
    expect(() => validateSqliteSchema(input)).toThrow('Unsupported SQLite type');
    input.tables.preferences.columns.theme.type = 'text';
    input.tables.preferences.engine = 'InnoDB';
    expect(() => validateSqliteSchema(input)).toThrow('unsupported field');
    expect(() => validateSqliteSchema({ version: 1, tables: { qbxsql_sqlite_owner: { columns: { id: { type: 'integer' } } } } })).toThrow('reserved');
    expect(() => validateSqliteSchema({ version: 1, tables: { 'bad; DROP TABLE users': { columns: { id: { type: 'integer' } } } } })).toThrow('Invalid SQLite identifier');
  });

  test('rejects duplicate case-insensitive identifiers and cross-table index names', () => {
    const input = schema();
    input.tables.Preferences = input.tables.preferences!;
    expect(() => validateSqliteSchema(input)).toThrow('duplicate identifiers');
    delete input.tables.Preferences;
    input.tables.preferences!.indexes = [{ name: 'preferences', columns: ['theme'] }];
    expect(() => validateSqliteSchema(input)).toThrow('Duplicate SQLite index');
  });

  test('validates AUTOINCREMENT, null defaults and foreign key actions', () => {
    const input = schema();
    input.tables.preferences!.columns.license!.autoIncrement = true;
    expect(() => validateSqliteSchema(input)).toThrow('autoIncrement requires');
    delete input.tables.preferences!.columns.license!.autoIncrement;
    input.tables.preferences!.columns.theme!.default = null;
    expect(() => validateSqliteSchema(input)).toThrow('NULL default requires');
    input.tables.preferences!.columns.theme!.nullable = true;
    input.tables.preferences!.foreignKeys = [{ name: 'owner_fk', columns: ['license'], references: { table: 'users', columns: ['license'] }, onDelete: 'CASCADE; DROP TABLE users' as 'CASCADE' }];
    expect(() => validateSqliteSchema(input)).toThrow('invalid referential action');
  });

  test('supports composite primary keys and WITHOUT ROWID', () => {
    const input = schema();
    delete input.tables.preferences!.columns.license!.primary;
    input.tables.preferences!.primaryKey = ['license', 'theme'];
    input.tables.preferences!.withoutRowid = true;
    expect(createSqliteTableSql('preferences', validateSqliteSchema(input).tables.preferences!)).toContain('PRIMARY KEY ("license", "theme")) STRICT, WITHOUT ROWID');
  });

  test('creates flagged composite keys in a fixed order', () => {
    const flagged = { type: 'text', primary: true } as const;
    for (const columns of [{ theme: flagged, license: flagged }, { license: flagged, theme: flagged }]) {
      expect(createSqliteTableSql('preferences', { columns })).toContain('PRIMARY KEY ("license", "theme")');
    }
  });

  test('ignores the order of columns flagged as primary but not of primaryKey', () => {
    const input = schema();
    const existing = actual();
    existing.get('preferences')!.primaryKey = ['theme', 'license'];
    input.tables.preferences!.columns.theme!.primary = true;
    expect(planSqliteSchema('admin', input, existing).actions).toEqual([]);
    delete input.tables.preferences!.columns.license!.primary;
    delete input.tables.preferences!.columns.theme!.primary;
    input.tables.preferences!.primaryKey = ['license', 'theme'];
    expect(planSqliteSchema('admin', input, existing).actions.map((action) => action.kind)).toEqual(['primaryKey']);
  });

  test('creates new tables with indexes but leaves matching tables unchanged', () => {
    expect(planSqliteSchema('admin', schema(), new Map()).actions[0]?.kind).toBe('createTable');
    expect(planSqliteSchema('admin', schema(), actual()).actions).toEqual([]);
  });

  test('compares number defaults of integer and real columns by value', () => {
    const kinds = (definition: SqliteColumnDefinition, defaultExpression: string | null) => {
      const desired = schema();
      desired.tables.preferences!.columns.theme = definition;
      const existing = actual();
      Object.assign(existing.get('preferences')!.columns.get('theme')!, { type: definition.type.toUpperCase(), defaultExpression });
      return planSqliteSchema('admin', desired, existing).actions.map((action) => action.kind);
    };
    for (const [type, value, stored] of [
      ['real', 0, '0.0'], ['real', 0, '(0.00)'], ['real', 1.5, '1.50'], ['real', 1000, '1e3'], ['real', '0.5', '.5'],
      ['integer', 1, '+1'], ['integer', true, '1.0'], ['integer', 5, "'5'"], ['integer', '9223372036854775807', '9223372036854775807'],
    ] as const) expect([type, value, stored, kinds({ type, default: value }, stored)]).toEqual([type, value, stored, []]);
    for (const [type, value, stored] of [
      ['real', 0, '1.0'], ['real', 0, null], ['real', 1, '10'], ['integer', '9223372036854775807', '9223372036854775806'],
      ['text', 1, '1.0'], ['any', 1, '1.0'], ['integer', 0, 'CURRENT_TIMESTAMP'],
    ] as const) expect([type, value, stored, kinds({ type, default: value }, stored)]).toEqual([type, value, stored, ['alterColumn']]);
  });

  test('adds nullable and literal-default columns automatically', () => {
    const input = schema();
    input.tables.preferences!.columns.note = { type: 'text', nullable: true };
    input.tables.preferences!.columns.enabled = { type: 'integer', default: true };
    const actions = planSqliteSchema('admin', input, actual()).actions;
    expect(actions).toHaveLength(2);
    expect(actions.every((action) => action.automatic)).toBe(true);
  });

  test('blocks unsafe additions and changed or removed columns', () => {
    const input = schema();
    input.tables.preferences!.columns.required = { type: 'integer' };
    input.tables.preferences!.columns.created = { type: 'text', defaultExpression: 'CURRENT_TIMESTAMP' };
    input.tables.preferences!.columns.theme!.type = 'blob';
    delete input.tables.preferences!.columns.license;
    const actions = planSqliteSchema('admin', input, actual()).actions;
    expect(actions.every((action) => !action.automatic)).toBe(true);
    expect(actions.map((action) => action.kind)).toContain('alterColumn');
    expect(actions.map((action) => action.kind)).toContain('dropColumn');
  });

  test('requires explicit migrations for unique indexes on existing data', () => {
    const input = schema();
    input.tables.preferences!.indexes = [{ name: 'theme_idx', columns: ['theme'], unique: true }];
    expect(planSqliteSchema('admin', input, actual()).actions[0]?.automatic).toBe(false);
    expect(planSqliteSchema('admin', input, new Map()).actions.every((action) => action.automatic)).toBe(true);
  });

  test('detects foreign keys and STRICT option drift', () => {
    const input = schema();
    input.tables.preferences!.strict = false;
    input.tables.preferences!.foreignKeys = [{ name: 'owner_fk', columns: ['license'], references: { table: 'users', columns: ['license'] } }];
    const kinds = planSqliteSchema('admin', input, actual()).actions.map((action) => action.kind);
    expect(kinds).toContain('tableOptions');
    expect(kinds).toContain('foreignKeys');
  });

  test('requires migration acknowledgements and protects metadata', () => {
    const input = schema();
    input.migrations = [{ version: 1, name: 'cleanup', operations: [{ type: 'dropTable', table: 'old' } as never] }];
    expect(() => validateSqliteSchema(input)).toThrow('allowDataLoss=true');
    input.migrations[0]!.operations = [{ type: 'sql', sql: 'DELETE FROM qbxsql_sqlite_registry', allowDataLoss: true }];
    expect(() => validateSqliteSchema(input)).toThrow('may not reference metadata');
    input.migrations[0]!.operations = [{ type: 'sql', sql: 'PRAGMA foreign_keys=OFF', allowDataLoss: true }];
    expect(() => validateSqliteSchema(input)).toThrow('transactional');
  });

  test('compiles structured migrations without exposing raw identifiers', () => {
    expect(sqliteMigrationSql({ type: 'renameTable', from: 'old', to: 'new' })).toBe('ALTER TABLE "old" RENAME TO "new"');
    expect(sqliteMigrationSql({ type: 'renameColumn', table: 'preferences', from: 'theme', to: 'style' })).toBe('ALTER TABLE "preferences" RENAME COLUMN "theme" TO "style"');
    expect(sqliteMigrationSql({ type: 'releaseTable', table: 'legacy', allowOwnershipTransfer: true })).toBeNull();
  });
});
