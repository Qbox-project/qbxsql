export type SqlPrimitive = string | number | boolean | bigint | null | Date | Buffer;
export type SqlParameter = SqlPrimitive | readonly SqlParameter[] | Record<string, unknown>;
export type SqlParameters = readonly SqlParameter[] | Record<string, SqlParameter> | undefined;

export interface FieldMetadata {
  name: string;
  table?: string;
  schema?: string;
  columnType?: number;
  characterSet?: number;
}

export interface DriverResult {
  rows: unknown;
  fields: FieldMetadata[];
  affectedRows: number | null;
  changedRows: number | null;
  insertId: number | string | null;
  warningStatus: number | null;
  hasResultSetHeader: boolean;
  command?: string;
}

export interface QueryOptions {
  invokingResource?: string;
  prepared?: boolean;
  normalized?: boolean;
}

export interface DatabaseConnection {
  query(sql: string, parameters?: readonly unknown[]): Promise<DriverResult>;
  execute(sql: string, parameters?: readonly unknown[]): Promise<DriverResult>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
  destroy(): void;
}

export interface PoolStatus {
  total: number;
  free: number;
  acquired: number;
  queued: number;
}

export interface DatabaseDriver {
  readonly dialect: 'mysql' | 'postgresql' | 'sqlite';
  readonly databaseName: string | null;
  readonly serverVersion: string | null;
  readonly ready: boolean;
  readonly namedPlaceholders?: boolean;

  normalizeParameters?(
    sql: string,
    parameters?: SqlParameters,
  ): [query: string, parameters: SqlParameter[]];
  connect(): Promise<void>;
  close(): Promise<void>;
  query(sql: string, parameters?: readonly unknown[]): Promise<DriverResult>;
  execute(sql: string, parameters?: readonly unknown[]): Promise<DriverResult>;
  acquire(): Promise<DatabaseConnection>;
  /** Reserved session for schema locks; must not consume the query pool. */
  acquireSchemaConnection?(): Promise<DatabaseConnection>;
  healthCheck?(): Promise<void>;
  isFatalError?(error: unknown): boolean;
  getPoolStatus?(): PoolStatus;
  onFatalError?(listener: (error: unknown) => void): void;
  refreshExtensionTypes?(): Promise<void>;
}

export interface TransactionStatement {
  query: string;
  parameters?: SqlParameters;
}
