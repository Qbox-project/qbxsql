import type { DatabaseConnection } from '../core/types.js';
import type { ActualSqliteTable, SqliteForeignKeyDefinition } from './types.js';

type Row = Record<string, unknown>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value as Row[] : [];
// Introspected index names include SQLite's own sqlite_autoindex_* names.
const quoteActual = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Removes quoted strings/identifiers before examining CREATE TABLE keywords. */
export function sqliteSqlKeywords(sql: string): string {
  return sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
}

export async function introspectSqliteDatabase(connection: DatabaseConnection): Promise<Map<string, ActualSqliteTable>> {
  const objects = rows((await connection.query("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND substr(lower(name), 1, 7) <> 'sqlite_' AND substr(lower(name), 1, 7) <> 'qbxsql_' AND substr(lower(name), 1, 8) <> '_qbxsql_' ORDER BY name")).rows);
  const tables = new Map<string, ActualSqliteTable>();
  for (const object of objects) {
    const name = String(object.name);
    const sql = String(object.sql ?? '');
    const columns = rows((await connection.query(`PRAGMA table_xinfo(${quoteActual(name)})`)).rows);
    const primary = columns.filter((column) => Number(column.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((column) => String(column.name));
    const indexes = rows((await connection.query(`PRAGMA index_list(${quoteActual(name)})`)).rows);
    // table_xinfo reports explicit NOT NULL and implicit STRICT/WITHOUT ROWID
    // constraints. A rowid alias also cannot store NULL but has notnull=0.
    // INTEGER PRIMARY KEY DESC is not an alias: its separate pk index
    // distinguishes it from aliases, including table-level PRIMARY KEY(id DESC).
    const rowidAlias = primary.length === 1
      && columns.some((column) => Number(column.pk) === 1 && String(column.type).toUpperCase() === 'INTEGER')
      && !indexes.some((index) => String(index.origin) === 'pk') ? primary[0] : undefined;
    const table: ActualSqliteTable = {
      name, sql,
      columns: new Map(columns.map((column) => [String(column.name), {
        name: String(column.name), type: String(column.type).toUpperCase(),
        nullable: Number(column.notnull) === 0 && String(column.name) !== rowidAlias,
        defaultExpression: column.dflt_value === null ? null : String(column.dflt_value),
        primaryPosition: Number(column.pk), hidden: Number(column.hidden),
      }])),
      indexes: new Map(), foreignKeys: [], primaryKey: primary,
      strict: /\)\s*(?:WITHOUT\s+ROWID\s*,\s*)?STRICT\b/i.test(sqliteSqlKeywords(sql)),
      withoutRowid: /\bWITHOUT\s+ROWID\s*(?:,\s*STRICT\s*)?$/i.test(sqliteSqlKeywords(sql)),
      autoIncrement: /\bAUTOINCREMENT\b/i.test(sqliteSqlKeywords(sql)),
    };
    for (const index of indexes) {
      if (String(index.origin) === 'pk') continue;
      const indexName = String(index.name);
      const info = rows((await connection.query(`PRAGMA index_xinfo(${quoteActual(indexName)})`)).rows)
        .filter((column) => Number(column.key) === 1).sort((a, b) => Number(a.seqno) - Number(b.seqno));
      table.indexes.set(indexName, {
        name: indexName, columns: info.map((column) => column.name === null ? '<expression>' : String(column.name)),
        unique: Number(index.unique) === 1, partial: Number(index.partial) === 1,
        descending: info.some((column) => Number(column.desc) === 1),
        customCollation: info.some((column) => String(column.coll).toUpperCase() !== 'BINARY'),
      });
    }
    const foreignKeys = new Map<number, Omit<SqliteForeignKeyDefinition, 'name'>>();
    for (const key of rows((await connection.query(`PRAGMA foreign_key_list(${quoteActual(name)})`)).rows).sort((a, b) => Number(a.seq) - Number(b.seq))) {
      const id = Number(key.id);
      let definition = foreignKeys.get(id);
      if (!definition) {
        definition = {
          columns: [], references: { table: String(key.table), columns: [] },
          onDelete: String(key.on_delete) as NonNullable<SqliteForeignKeyDefinition['onDelete']>,
          onUpdate: String(key.on_update) as NonNullable<SqliteForeignKeyDefinition['onUpdate']>,
        };
        foreignKeys.set(id, definition);
      }
      definition.columns.push(String(key.from));
      definition.references.columns.push(String(key.to));
    }
    table.foreignKeys = [...foreignKeys.values()];
    tables.set(name, table);
  }
  return tables;
}
