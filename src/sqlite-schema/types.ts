export type SqliteColumnType = 'integer' | 'real' | 'text' | 'blob' | 'any';

export interface SqliteColumnDefinition {
  type: SqliteColumnType;
  nullable?: boolean;
  primary?: boolean;
  autoIncrement?: boolean;
  default?: string | number | boolean | null;
  defaultExpression?: 'CURRENT_TIMESTAMP' | 'CURRENT_DATE' | 'CURRENT_TIME';
}

export interface SqliteIndexDefinition {
  name: string;
  columns: string[];
  unique?: boolean;
}

export interface SqliteForeignKeyDefinition {
  name: string;
  columns: string[];
  references: { table: string; columns: string[] };
  onDelete?: 'RESTRICT' | 'CASCADE' | 'SET NULL' | 'SET DEFAULT' | 'NO ACTION';
  onUpdate?: 'RESTRICT' | 'CASCADE' | 'SET NULL' | 'SET DEFAULT' | 'NO ACTION';
}

export interface SqliteTableDefinition {
  columns: Record<string, SqliteColumnDefinition>;
  primaryKey?: string[];
  indexes?: SqliteIndexDefinition[];
  foreignKeys?: SqliteForeignKeyDefinition[];
  /** Strict typing is enabled unless explicitly disabled. */
  strict?: boolean;
  withoutRowid?: boolean;
}

export type SqliteMigrationOperation =
  | { type: 'renameTable'; from: string; to: string }
  | { type: 'renameColumn'; table: string; from: string; to: string }
  | { type: 'dropTable'; table: string; allowDataLoss: true }
  | { type: 'dropColumn'; table: string; column: string; allowDataLoss: true }
  | { type: 'addColumn'; table: string; column: string; definition: SqliteColumnDefinition }
  | { type: 'addIndex'; table: string; definition: SqliteIndexDefinition }
  | { type: 'dropIndex'; table: string; index: string }
  | { type: 'releaseTable'; table: string; allowOwnershipTransfer: true }
  /** One statement per operation. Rebuild a table with an explicit sequence. */
  | { type: 'sql'; sql: string; allowDataLoss: true };

export interface SqliteMigrationDefinition {
  version: number;
  name: string;
  operations: SqliteMigrationOperation[];
  allowBlocking?: boolean;
}

export interface SqliteResourceSchema {
  version: number;
  tables: Record<string, SqliteTableDefinition>;
  migrations?: SqliteMigrationDefinition[];
}

export interface ActualSqliteColumn {
  name: string;
  type: string;
  nullable: boolean;
  defaultExpression: string | null;
  primaryPosition: number;
  hidden: number;
}

export interface ActualSqliteIndex {
  name: string;
  columns: string[];
  unique: boolean;
  partial: boolean;
  descending: boolean;
  customCollation: boolean;
}

export interface ActualSqliteTable {
  name: string;
  sql: string;
  columns: Map<string, ActualSqliteColumn>;
  indexes: Map<string, ActualSqliteIndex>;
  foreignKeys: Omit<SqliteForeignKeyDefinition, 'name'>[];
  primaryKey: string[];
  strict: boolean;
  withoutRowid: boolean;
  autoIncrement: boolean;
}

export interface SqliteSchemaAction {
  kind: string;
  sql: string;
  safe: boolean;
  dataSafe: boolean;
  onlineSafe: boolean;
  automatic: boolean;
  risk: 'low' | 'medium' | 'high';
  algorithm: 'CREATE' | 'TRANSACTIONAL' | 'MANUAL';
  reason: string;
  table?: string;
}

export interface SqliteSchemaPlan {
  resource: string;
  version: number;
  actions: SqliteSchemaAction[];
  warnings: string[];
}

export interface SqliteSchemaEnsureResult extends SqliteSchemaPlan {
  checksum: string;
  dryRun: boolean;
  appliedActions: string[];
  appliedMigrations: number[];
}

export interface SqliteSchemaAdoptionResult extends SqliteSchemaEnsureResult {
  adoption: true;
  baselineVersion: number;
}
