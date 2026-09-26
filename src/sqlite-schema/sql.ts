import type { SqliteColumnDefinition, SqliteIndexDefinition, SqliteMigrationOperation, SqliteTableDefinition } from './types.js';
import { sqliteIdentifier, sqlitePrimaryKey } from './validate.js';

export function quoteSqliteIdentifier(name: string): string {
  sqliteIdentifier(name);
  return `"${name}"`;
}

export function sqliteDefaultSql(column: SqliteColumnDefinition): string | null {
  if (column.defaultExpression !== undefined) return column.defaultExpression;
  if (column.default === undefined || column.default === null) return null;
  if (typeof column.default === 'string') return `'${column.default.replaceAll("'", "''")}'`;
  if (typeof column.default === 'boolean') return column.default ? '1' : '0';
  return String(column.default);
}

export function sqliteColumnSql(name: string, column: SqliteColumnDefinition, primary = false): string {
  const parts = [quoteSqliteIdentifier(name), column.type.toUpperCase()];
  if (primary) parts.push('PRIMARY KEY');
  if (column.autoIncrement) parts.push('AUTOINCREMENT');
  if (column.nullable !== true || primary) parts.push('NOT NULL');
  const defaultValue = sqliteDefaultSql(column);
  if (defaultValue !== null) parts.push(`DEFAULT ${defaultValue}`);
  else if (column.default === null) parts.push('DEFAULT NULL');
  return parts.join(' ');
}

export function createSqliteTableSql(name: string, table: SqliteTableDefinition): string {
  const primary = sqlitePrimaryKey(table);
  const inline = primary.length === 1 ? primary[0] : undefined;
  const definitions = Object.entries(table.columns).map(([name, column]) => sqliteColumnSql(name, column, name === inline));
  if (primary.length > 1) definitions.push(`PRIMARY KEY (${primary.map(quoteSqliteIdentifier).join(', ')})`);
  for (const key of table.foreignKeys ?? []) {
    definitions.push(`CONSTRAINT ${quoteSqliteIdentifier(key.name)} FOREIGN KEY (${key.columns.map(quoteSqliteIdentifier).join(', ')}) REFERENCES ${quoteSqliteIdentifier(key.references.table)} (${key.references.columns.map(quoteSqliteIdentifier).join(', ')}) ON DELETE ${key.onDelete ?? 'NO ACTION'} ON UPDATE ${key.onUpdate ?? 'NO ACTION'}`);
  }
  const options = [table.strict !== false ? 'STRICT' : '', table.withoutRowid ? 'WITHOUT ROWID' : ''].filter(Boolean);
  return `CREATE TABLE ${quoteSqliteIdentifier(name)} (${definitions.join(', ')})${options.length ? ` ${options.join(', ')}` : ''}`;
}

export function createSqliteIndexSql(table: string, index: SqliteIndexDefinition): string {
  return `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quoteSqliteIdentifier(index.name)} ON ${quoteSqliteIdentifier(table)} (${index.columns.map(quoteSqliteIdentifier).join(', ')})`;
}

export function sqliteMigrationSql(operation: SqliteMigrationOperation): string | null {
  switch (operation.type) {
    case 'renameTable': return `ALTER TABLE ${quoteSqliteIdentifier(operation.from)} RENAME TO ${quoteSqliteIdentifier(operation.to)}`;
    case 'renameColumn': return `ALTER TABLE ${quoteSqliteIdentifier(operation.table)} RENAME COLUMN ${quoteSqliteIdentifier(operation.from)} TO ${quoteSqliteIdentifier(operation.to)}`;
    case 'dropTable': return `DROP TABLE ${quoteSqliteIdentifier(operation.table)}`;
    case 'dropColumn': return `ALTER TABLE ${quoteSqliteIdentifier(operation.table)} DROP COLUMN ${quoteSqliteIdentifier(operation.column)}`;
    case 'addColumn': return `ALTER TABLE ${quoteSqliteIdentifier(operation.table)} ADD COLUMN ${sqliteColumnSql(operation.column, operation.definition)}`;
    case 'addIndex': return createSqliteIndexSql(operation.table, operation.definition);
    case 'dropIndex': return `DROP INDEX ${quoteSqliteIdentifier(operation.index)}`;
    case 'releaseTable': return null;
    case 'sql': return operation.sql;
  }
}
