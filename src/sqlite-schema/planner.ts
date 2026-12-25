import { canonicalNumber, stableChecksum } from '../schema/validate.js';
import { sqliteSqlKeywords } from './introspect.js';
import { createSqliteIndexSql, createSqliteTableSql, quoteSqliteIdentifier, sqliteColumnSql, sqliteDefaultSql } from './sql.js';
import type { ActualSqliteTable, SqliteColumnType, SqliteForeignKeyDefinition, SqliteResourceSchema, SqliteSchemaAction, SqliteSchemaPlan } from './types.js';
import { sqlitePrimaryKey } from './validate.js';

export function sqliteAction(kind: string, sql: string, reason: string, automatic: boolean, table?: string): SqliteSchemaAction {
  return {
    kind, sql, reason, automatic, safe: automatic, dataSafe: automatic,
    // SQLite DDL shares the database's writer reservation, including safe additions.
    onlineSafe: false, risk: automatic ? 'low' : 'high',
    algorithm: automatic ? kind === 'createTable' ? 'CREATE' : 'TRANSACTIONAL' : 'MANUAL',
    ...(table === undefined ? {} : { table }),
  };
}

function normalDefault(value: string | null): string | null {
  if (value === null) return null;
  let normalized = value.trim();
  while (normalized.startsWith('(') && normalized.endsWith(')')) normalized = normalized.slice(1, -1).trim();
  if (/^NULL$/i.test(normalized)) return null;
  return normalized.startsWith("'") ? normalized : normalized.toUpperCase();
}

/** SQLite keeps defaults as written, but 0, 0.0 and '0' mean the same in an integer or real column. */
function sameDefault(type: SqliteColumnType, desired: string | null, actual: string | null): boolean {
  const [expected, stored] = [desired, actual].map(normalDefault);
  if (expected === stored) return true;
  if (!expected || !stored || !['integer', 'real'].includes(type)) return false;
  const [left, right] = [expected, stored].map((value) => canonicalNumber(value.replace(/^'(.*)'$/, '$1')));
  return left !== null && left === right;
}

function foreignSignature(key: Omit<SqliteForeignKeyDefinition, 'name'>): string {
  return stableChecksum({
    columns: key.columns.map((name) => name.toLowerCase()),
    table: key.references.table.toLowerCase(), columnsTo: key.references.columns.map((name) => name.toLowerCase()),
    onDelete: key.onDelete ?? 'NO ACTION', onUpdate: key.onUpdate ?? 'NO ACTION',
  });
}

export function planSqliteSchema(resource: string, schema: SqliteResourceSchema, actual: Map<string, ActualSqliteTable>): SqliteSchemaPlan {
  const actions: SqliteSchemaAction[] = [];
  const warnings: string[] = [];
  for (const [name, desired] of Object.entries(schema.tables)) {
    for (const key of desired.foreignKeys ?? []) {
      const targetName = key.references.table.toLowerCase();
      const declaredTarget = Object.entries(schema.tables).find(([table]) => table.toLowerCase() === targetName)?.[1];
      const existingTarget = [...actual.values()].find((table) => table.name.toLowerCase() === targetName);
      const targetColumns = declaredTarget ? Object.keys(declaredTarget.columns) : existingTarget ? [...existingTarget.columns.keys()] : null;
      if (!targetColumns || key.references.columns.some((column) => !targetColumns.some((target) => target.toLowerCase() === column.toLowerCase()))) {
        actions.push(sqliteAction('foreignKeyTarget', `-- Declare or migrate the referenced table and columns for ${quoteSqliteIdentifier(key.name)}.`, `Foreign key '${key.name}' references a missing table or column in '${key.references.table}'.`, false, name));
      }
    }
    const existing = actual.get(name);
    if (!existing) {
      actions.push(sqliteAction('createTable', createSqliteTableSql(name, desired), `Create SQLite table '${name}'.`, true, name));
      for (const index of desired.indexes ?? []) actions.push(sqliteAction('addIndex', createSqliteIndexSql(name, index), `Create index '${index.name}' on the new table.`, true, name));
      continue;
    }
    const rebuild = (kind: string, reason: string) => actions.push(sqliteAction(kind, `-- Rebuild ${quoteSqliteIdentifier(name)} through an explicit versioned migration.`, reason, false, name));
    if (existing.strict !== (desired.strict !== false) || existing.withoutRowid !== (desired.withoutRowid === true)) rebuild('tableOptions', `Changing STRICT or WITHOUT ROWID for '${name}' requires a table rebuild.`);
    const primary = sqlitePrimaryKey(desired);
    // Lua tables are unordered, so only primaryKey can fix the order of the key columns.
    const keyColumns = (names: string[]) => JSON.stringify(desired.primaryKey ? names : [...names].sort());
    if (keyColumns(existing.primaryKey) !== keyColumns(primary)) rebuild('primaryKey', `Changing the primary key of '${name}' requires an explicit migration.`);
    if (existing.autoIncrement !== Object.values(desired.columns).some((column) => column.autoIncrement)) rebuild('autoIncrement', `Changing AUTOINCREMENT for '${name}' requires a table rebuild.`);
    if (/\b(?:CHECK|COLLATE|DEFERRABLE|GENERATED)\b/i.test(sqliteSqlKeywords(existing.sql))) {
      rebuild('unsupportedConstraint', `Table '${name}' has CHECK, COLLATE, DEFERRABLE or generated-column semantics not represented by the declaration.`);
    }
    for (const [columnName, definition] of Object.entries(desired.columns)) {
      const column = existing.columns.get(columnName);
      if (!column) {
        const safe = !primary.includes(columnName) && !definition.autoIncrement && definition.defaultExpression === undefined && (definition.nullable === true || (definition.default !== undefined && definition.default !== null));
        actions.push(sqliteAction('addColumn', `ALTER TABLE ${quoteSqliteIdentifier(name)} ADD COLUMN ${sqliteColumnSql(columnName, definition)}`, safe ? `Add column '${name}.${columnName}' with a compatible default/nullability.` : `Adding '${name}.${columnName}' needs an explicit migration to populate existing rows or rebuild constraints.`, safe, name));
      } else if (column.type !== definition.type.toUpperCase() || column.nullable !== (definition.nullable === true && !primary.includes(columnName)) || column.hidden !== 0 || !sameDefault(definition.type, sqliteDefaultSql(definition), column.defaultExpression)) {
        rebuild('alterColumn', `Changing '${name}.${columnName}' requires a table rebuild with an explicit data conversion.`);
      }
    }
    for (const columnName of existing.columns.keys()) if (!Object.hasOwn(desired.columns, columnName)) rebuild('dropColumn', `Column '${name}.${columnName}' is not declared; remove it in an explicit migration.`);
    const desiredIndexes = new Set((desired.indexes ?? []).map((index) => index.name));
    for (const index of desired.indexes ?? []) {
      const current = existing.indexes.get(index.name);
      if (!current) actions.push(sqliteAction('addIndex', createSqliteIndexSql(name, index), index.unique ? `Unique index '${index.name}' requires an explicit migration to validate existing rows.` : `Create index '${index.name}'.`, !index.unique, name));
      else if (JSON.stringify(current.columns) !== JSON.stringify(index.columns) || current.unique !== (index.unique === true) || current.partial || current.descending || current.customCollation) rebuild('alterIndex', `Index '${index.name}' differs; drop and recreate it through an explicit migration.`);
    }
    for (const indexName of existing.indexes.keys()) if (!desiredIndexes.has(indexName)) rebuild('dropIndex', `Index '${indexName}' is not declared; remove it through an explicit migration.`);
    const actualKeys = existing.foreignKeys.map(foreignSignature).sort();
    const desiredKeys = (desired.foreignKeys ?? []).map(foreignSignature).sort();
    if (JSON.stringify(actualKeys) !== JSON.stringify(desiredKeys)) rebuild('foreignKeys', `Changing foreign keys of '${name}' requires an explicit table rebuild.`);
  }
  return { resource, version: schema.version, actions, warnings };
}
