import { stableChecksum } from '../schema/validate.js';
import {
  commentOnColumnSql,
  commentOnTableSql,
  createPostgresIndexSql,
  createPostgresTableSql,
  postgresCheckSql,
  postgresColumnSql,
  postgresDefault,
  postgresExclusionSql,
  postgresForeignKeySql,
  postgresType,
  qualifiedTable,
  quotePostgresIdentifier,
} from './sql.js';
import type {
  ActualPostgresForeignKey,
  ActualPostgresIndex,
  ActualPostgresTable,
  PostgresColumnDefinition,
  PostgresForeignKeyDefinition,
  PostgresIndexDefinition,
  PostgresResourceSchema,
  PostgresSchemaAction,
  PostgresSchemaPlan,
} from './types.js';
import { postgresPrimaryKey } from './validate.js';

/**
 * Strips an outer paren pair only when it actually wraps the whole text:
 * '(a > 0) and (b > 0)' must not become 'a > 0) and (b > 0'. An unbalanced
 * scan simply leaves the text alone, which at worst reports drift instead of
 * corrupting the comparison.
 */
function stripOuterParens(value: string): string {
  let normalized = value;
  while (normalized.startsWith('(') && normalized.endsWith(')')) {
    let depth = 0;
    let wraps = true;
    for (let index = 0; index < normalized.length; index += 1) {
      const char = normalized[index];
      if (char === '(') depth += 1;
      else if (char === ')') {
        depth -= 1;
        if (depth === 0 && index < normalized.length - 1) {
          wraps = false;
          break;
        }
      }
    }
    if (!wraps || depth !== 0) break;
    normalized = normalized.slice(1, -1).trim();
  }
  return normalized;
}

export function normalizeSql(value: string | null | undefined): string {
  if (!value) return '';
  return stripOuterParens(value.trim().replace(/\s+/g, ' ').replaceAll('"', '').toLowerCase());
}

function normalizeDefault(value: string | null): string {
  return normalizeSql(value)
    .replace(/::(?:character varying|character|text|jsonb?|uuid|timestamp(?: with(?:out)? time zone)?)/g, '')
    .trim()
    // PostgreSQL keeps no default for a bare NULL.
    .replace(/^null$/, '');
}

/** The json type keeps the text of a default, including the random key order of a Lua table. */
function sameJsonDefault(left: string | null, right: string | null): boolean {
  const [current, desired] = [left, right].map((value) => {
    const literal = /^'((?:[^']|'')*)'::jsonb?$/.exec(value ?? '')?.[1];
    return literal && stableChecksum(JSON.parse(literal.replaceAll("''", "'")));
  });
  return Boolean(current) && current === desired;
}

function normalizeExpression(value: string | null | undefined): string {
  return normalizeSql(value)
    .replace(/::(?:smallint|integer|bigint|numeric|real|double precision|text|boolean|uuid)\b/g, '')
    .trim();
}

function sameArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) =>
    normalizeSql(value) === normalizeSql(right[index]));
}

function automaticAction(
  input: Omit<PostgresSchemaAction, 'safe' | 'dataSafe' | 'onlineSafe' | 'automatic' | 'risk'> &
    Partial<Pick<PostgresSchemaAction, 'safe' | 'dataSafe' | 'onlineSafe' | 'automatic' | 'risk'>>,
): PostgresSchemaAction {
  return {
    safe: true,
    dataSafe: true,
    onlineSafe: true,
    automatic: true,
    risk: 'low',
    ...input,
  };
}

function manualAction(
  input: Omit<PostgresSchemaAction, 'safe' | 'dataSafe' | 'onlineSafe' | 'automatic' | 'risk'> &
    Partial<Pick<PostgresSchemaAction, 'safe' | 'dataSafe' | 'onlineSafe' | 'risk'>>,
): PostgresSchemaAction {
  return {
    safe: true,
    dataSafe: true,
    onlineSafe: false,
    automatic: false,
    risk: 'medium',
    ...input,
  };
}

function safeWidening(actual: string, desired: PostgresColumnDefinition): boolean {
  const source = normalizeSql(actual);
  if (desired.type === 'text' && /^character varying(?:\(\d+\))?$/.test(source)) return true;
  if (desired.type !== 'varchar') return false;
  const match = /^character varying\((\d+)\)$/.exec(source);
  return Boolean(match && Number(match[1]) <= (desired.length ?? 0));
}

const indoptionDesc = 0x1;
const indoptionNullsFirst = 0x2;

/**
 * pg_get_indexdef(..., attrsOnly) prints the bare column or expression and
 * omits ordering, so declared ordering is compared against the indoption
 * bitmask instead. PostgreSQL defaults NULLS LAST for ASC and FIRST for DESC.
 */
function indexOrderingMatches(
  actual: ActualPostgresIndex,
  desired: PostgresIndexDefinition,
): boolean {
  const options = actual.columnOptions;
  if (!options || options.length === 0) {
    // Older introspection payloads cannot report ordering; only a declared
    // non-default ordering is treated as drift we cannot confirm.
    return desired.columns.every(
      (column) => typeof column === 'string' || (!column.order && !column.nulls),
    );
  }

  return desired.columns.every((column, index) => {
    const option = options[index] ?? 0;
    const actualDescending = (option & indoptionDesc) !== 0;
    const actualNullsFirst = (option & indoptionNullsFirst) !== 0;
    const desiredDescending = typeof column === 'string' ? false : column.order === 'DESC';
    const desiredNulls = typeof column === 'string' ? undefined : column.nulls;
    const desiredNullsFirst =
      desiredNulls === undefined ? desiredDescending : desiredNulls === 'FIRST';
    return actualDescending === desiredDescending && actualNullsFirst === desiredNullsFirst;
  });
}

function indexMatches(
  actual: ActualPostgresIndex,
  desired: PostgresIndexDefinition,
): boolean {
  const desiredColumns = desired.columns.map((column) =>
    typeof column === 'string' ? column : column.name,
  );
  const desiredOptions = Object.fromEntries(
    Object.entries(desired.options ?? {}).map(([key, value]) => [key, String(value)]),
  );
  const actualOptions = actual.options ?? {};
  return (
    actual.valid &&
    actual.unique === (desired.unique ?? false) &&
    actual.method === (desired.method ?? 'btree') &&
    sameArray(actual.columns, desiredColumns) &&
    desired.columns.every((column, index) =>
      typeof column === 'string' ||
      column.operatorClass === undefined ||
      (actual.operatorClasses ?? [])[index] === column.operatorClass) &&
    indexOrderingMatches(actual, desired) &&
    sameArray(actual.include, desired.include ?? []) &&
    Object.keys(desiredOptions).length === Object.keys(actualOptions).length &&
    Object.entries(desiredOptions).every(([key, value]) => actualOptions[key] === value) &&
    normalizeSql(actual.predicate) === normalizeSql(desired.canonicalPredicate ?? desired.where)
  );
}

function foreignKeyMatches(
  actual: ActualPostgresForeignKey,
  desired: PostgresForeignKeyDefinition,
): boolean {
  return (
    sameArray(actual.columns, desired.columns) &&
    actual.referencedTable === desired.references.table &&
    sameArray(actual.referencedColumns, desired.references.columns) &&
    actual.onDelete === (desired.onDelete ?? 'NO ACTION') &&
    actual.onUpdate === (desired.onUpdate ?? 'NO ACTION') &&
    actual.deferrable === (desired.deferrable ?? false) &&
    actual.initiallyDeferred === (desired.initiallyDeferred ?? false)
  );
}

function planExistingTable(
  name: string,
  desired: PostgresResourceSchema['tables'][string],
  actual: ActualPostgresTable,
  actions: PostgresSchemaAction[],
  deferred: PostgresSchemaAction[],
  warnings: string[],
): void {
  if (actual.comment !== (desired.comment ?? '')) {
    actions.push(automaticAction({
      kind: 'setTableComment',
      sql: commentOnTableSql(name, desired.comment ?? ''),
      algorithm: 'TRANSACTIONAL',
      reason: `update comment on public.${name}`,
      table: name,
    }));
  }

  for (const [columnName, column] of Object.entries(desired.columns)) {
    const current = actual.columns.get(columnName);
    if (!current) {
      const metadataSafe =
        column.nullable === true ||
        column.default !== undefined ||
        (column.defaultExpression !== undefined &&
          column.defaultExpression !== 'gen_random_uuid()');
      const action = {
        kind: 'addColumn',
        sql: `ALTER TABLE ${qualifiedTable(name)} ADD COLUMN ${postgresColumnSql(columnName, column)}`,
        algorithm: 'TRANSACTIONAL' as const,
        reason: metadataSafe
          ? `add metadata-safe column public.${name}.${columnName}`
          : `column public.${name}.${columnName} requires a backfill or volatile default`,
        table: name,
      };
      actions.push(metadataSafe ? automaticAction(action) : manualAction({
        ...action,
        risk: 'high',
      }));
      continue;
    }

    const desiredType = normalizeSql(postgresType(column));
    if (normalizeSql(current.formattedType) !== desiredType) {
      const widening = safeWidening(current.formattedType, column);
      const action = {
        kind: 'alterColumnType',
        sql: `ALTER TABLE ${qualifiedTable(name)} ALTER COLUMN ${quotePostgresIdentifier(columnName)} TYPE ${postgresType(column)}`,
        algorithm: 'TRANSACTIONAL' as const,
        reason: widening
          ? `widen public.${name}.${columnName} without a table rewrite`
          : `type conversion for public.${name}.${columnName} requires an explicit migration and USING expression when needed`,
        table: name,
      };
      actions.push(widening ? automaticAction(action) : manualAction({
        ...action,
        dataSafe: false,
        risk: 'high',
      }));
    }

    const desiredNullable = column.nullable === true;
    if (current.nullable !== desiredNullable) {
      const relaxing = desiredNullable;
      const action = {
        kind: relaxing ? 'dropNotNull' : 'setNotNull',
        sql: `ALTER TABLE ${qualifiedTable(name)} ALTER COLUMN ${quotePostgresIdentifier(columnName)} ${relaxing ? 'DROP' : 'SET'} NOT NULL`,
        algorithm: 'TRANSACTIONAL' as const,
        reason: relaxing
          ? `allow NULL in public.${name}.${columnName}`
          : `NOT NULL for public.${name}.${columnName} requires validation/backfill`,
        table: name,
      };
      actions.push(relaxing ? automaticAction(action) : manualAction({
        ...action,
        risk: 'high',
      }));
    }

    const desiredDefault = postgresDefault(column);
    const comparableDefault =
      column.canonicalDefault !== undefined && desiredDefault !== null
        ? column.canonicalDefault
        : desiredDefault;
    if (
      normalizeDefault(current.defaultExpression) !== normalizeDefault(comparableDefault) &&
      !sameJsonDefault(current.defaultExpression, comparableDefault)
    ) {
      actions.push(automaticAction({
        kind: desiredDefault === null ? 'dropDefault' : 'setDefault',
        sql: `ALTER TABLE ${qualifiedTable(name)} ALTER COLUMN ${quotePostgresIdentifier(columnName)} ${desiredDefault === null ? 'DROP DEFAULT' : `SET DEFAULT ${desiredDefault}`}`,
        algorithm: 'TRANSACTIONAL',
        reason: `update default for public.${name}.${columnName}`,
        table: name,
      }));
    }

    const desiredIdentity =
      column.identity === 'always' ? 'a' : column.identity === 'byDefault' ? 'd' : '';
    if (current.identity !== desiredIdentity) {
      actions.push(manualAction({
        kind: 'alterIdentity',
        sql: `-- alter identity for ${qualifiedTable(name)}.${quotePostgresIdentifier(columnName)}`,
        algorithm: 'MANUAL',
        reason: `identity changes for public.${name}.${columnName} require an explicit migration`,
        table: name,
        risk: 'high',
      }));
    }

    if (current.comment !== (column.comment ?? '')) {
      actions.push(automaticAction({
        kind: 'setColumnComment',
        sql: commentOnColumnSql(name, columnName, column.comment ?? ''),
        algorithm: 'TRANSACTIONAL',
        reason: `update comment on public.${name}.${columnName}`,
        table: name,
      }));
    }
  }

  for (const column of actual.columns.keys()) {
    if (!desired.columns[column]) {
      warnings.push(`public.${name}.${column} exists but is not declared; it will not be dropped automatically`);
    }
  }

  const primary = postgresPrimaryKey(desired);
  // Lua tables are unordered, so only primaryKey can fix the order of the key columns.
  const currentPrimary = desired.primaryKey ? actual.primaryKey : [...actual.primaryKey].sort();
  if (!sameArray(primary, currentPrimary)) {
    actions.push(manualAction({
      kind: 'setPrimaryKey',
      sql:
        primary.length > 0
          ? `ALTER TABLE ${qualifiedTable(name)} ADD PRIMARY KEY (${primary.map(quotePostgresIdentifier).join(', ')})`
          : `ALTER TABLE ${qualifiedTable(name)} DROP CONSTRAINT ${quotePostgresIdentifier(actual.primaryKeyName ?? `${name}_pkey`)}`,
      algorithm: 'MANUAL',
      reason: `primary-key changes for public.${name} require an explicit migration`,
      table: name,
      risk: 'high',
    }));
  }

  const desiredIndexes = new Map((desired.indexes ?? []).map((index) => [index.name, index]));
  for (const index of desired.indexes ?? []) {
    const current = actual.indexes.get(index.name);
    if (!current) {
      actions.push(automaticAction({
        kind: 'addIndex',
        sql: createPostgresIndexSql(name, index, true),
        algorithm: 'CONCURRENT',
        reason: `build index ${index.name} without blocking writes`,
        table: name,
      }));
    } else if (!current.valid) {
      actions.push(automaticAction({
        kind: 'dropInvalidIndex',
        sql: `DROP INDEX CONCURRENTLY IF EXISTS "public".${quotePostgresIdentifier(index.name)}`,
        algorithm: 'CONCURRENT',
        reason: `remove invalid interrupted index ${index.name}`,
        table: name,
      }));
      actions.push(automaticAction({
        kind: 'addIndex',
        sql: createPostgresIndexSql(name, index, true),
        algorithm: 'CONCURRENT',
        reason: `rebuild invalid index ${index.name}`,
        table: name,
      }));
    } else if (!indexMatches(current, index)) {
      actions.push(manualAction({
        kind: 'replaceIndex',
        sql: createPostgresIndexSql(name, index, true),
        algorithm: 'CONCURRENT',
        reason: `index ${index.name} differs and requires an explicit drop/replacement migration`,
        table: name,
      }));
    }
  }
  for (const index of actual.indexes.values()) {
    if (!index.primary && !desiredIndexes.has(index.name)) {
      warnings.push(`index public.${index.name} is not declared; it will not be dropped automatically`);
    }
  }

  const desiredChecks = new Map((desired.checks ?? []).map((check) => [check.name, check]));
  for (const check of desired.checks ?? []) {
    const current = actual.checks.get(check.name);
    if (!current) {
      actions.push(automaticAction({
        kind: 'addCheck',
        sql: `ALTER TABLE ${qualifiedTable(name)} ADD ${postgresCheckSql(check, true)}`,
        algorithm: 'NOT VALID',
        reason: `enforce ${check.name} for new writes before validating existing rows`,
        table: name,
      }));
      actions.push(automaticAction({
        kind: 'validateCheck',
        sql: `ALTER TABLE ${qualifiedTable(name)} VALIDATE CONSTRAINT ${quotePostgresIdentifier(check.name)}`,
        algorithm: 'VALIDATE',
        reason: `validate existing rows for ${check.name}`,
        table: name,
      }));
    } else if (
      normalizeExpression(current.expression) !==
      normalizeExpression(check.canonicalExpression ?? check.expression)
    ) {
      actions.push(manualAction({
        kind: 'replaceCheck',
        sql: `ALTER TABLE ${qualifiedTable(name)} ADD ${postgresCheckSql(check, true)}`,
        algorithm: 'MANUAL',
        reason: `check ${check.name} differs and requires an explicit replacement migration`,
        table: name,
      }));
    } else if (!current.validated) {
      actions.push(automaticAction({
        kind: 'validateCheck',
        sql: `ALTER TABLE ${qualifiedTable(name)} VALIDATE CONSTRAINT ${quotePostgresIdentifier(check.name)}`,
        algorithm: 'VALIDATE',
        reason: `complete validation for ${check.name}`,
        table: name,
      }));
    }
  }
  for (const check of actual.checks.values()) {
    if (!desiredChecks.has(check.name)) {
      warnings.push(`check constraint public.${name}.${check.name} is not declared`);
    }
  }

  const desiredForeignKeys = new Map(
    (desired.foreignKeys ?? []).map((foreignKey) => [foreignKey.name, foreignKey]),
  );
  for (const foreignKey of desired.foreignKeys ?? []) {
    const current = actual.foreignKeys.get(foreignKey.name);
    if (!current) {
      // The table or column it references may be created after this table.
      deferred.push(automaticAction({
        kind: 'addForeignKey',
        sql: `ALTER TABLE ${qualifiedTable(name)} ADD ${postgresForeignKeySql(foreignKey, true)}`,
        algorithm: 'NOT VALID',
        reason: `enforce ${foreignKey.name} for new writes before validating existing rows`,
        table: name,
      }));
      deferred.push(automaticAction({
        kind: 'validateForeignKey',
        sql: `ALTER TABLE ${qualifiedTable(name)} VALIDATE CONSTRAINT ${quotePostgresIdentifier(foreignKey.name)}`,
        algorithm: 'VALIDATE',
        reason: `validate existing rows for ${foreignKey.name}`,
        table: name,
      }));
    } else if (!foreignKeyMatches(current, foreignKey)) {
      actions.push(manualAction({
        kind: 'replaceForeignKey',
        sql: `ALTER TABLE ${qualifiedTable(name)} ADD ${postgresForeignKeySql(foreignKey, true)}`,
        algorithm: 'MANUAL',
        reason: `foreign key ${foreignKey.name} differs and requires an explicit replacement migration`,
        table: name,
      }));
    } else if (!current.validated) {
      actions.push(automaticAction({
        kind: 'validateForeignKey',
        sql: `ALTER TABLE ${qualifiedTable(name)} VALIDATE CONSTRAINT ${quotePostgresIdentifier(foreignKey.name)}`,
        algorithm: 'VALIDATE',
        reason: `complete validation for ${foreignKey.name}`,
        table: name,
      }));
    }
  }
  for (const foreignKey of actual.foreignKeys.values()) {
    if (!desiredForeignKeys.has(foreignKey.name)) {
      warnings.push(`foreign key public.${name}.${foreignKey.name} is not declared`);
    }
  }

  const desiredExclusions = new Map(
    (desired.exclusions ?? []).map((exclusion) => [exclusion.name, exclusion]),
  );
  const actualExclusions = actual.exclusions ?? new Map();
  for (const exclusion of desired.exclusions ?? []) {
    const current = actualExclusions.get(exclusion.name);
    const desiredDefinition = postgresExclusionSql(exclusion)
      .replace(/^CONSTRAINT\s+"[^"]+"\s+/i, '');
    if (!current) {
      actions.push(manualAction({
        kind: 'addExclusion',
        sql: `ALTER TABLE ${qualifiedTable(name)} ADD ${postgresExclusionSql(exclusion)}`,
        algorithm: 'MANUAL',
        reason: `exclusion constraint ${exclusion.name} builds an index and requires an explicit blocking migration`,
        table: name,
        risk: 'high',
      }));
    } else if (
      normalizeSql(current.definition) !==
      normalizeSql(exclusion.canonicalDefinition ?? desiredDefinition)
    ) {
      actions.push(manualAction({
        kind: 'replaceExclusion',
        sql: `ALTER TABLE ${qualifiedTable(name)} ADD ${postgresExclusionSql(exclusion)}`,
        algorithm: 'MANUAL',
        reason: `exclusion constraint ${exclusion.name} differs and requires an explicit replacement migration`,
        table: name,
        risk: 'high',
      }));
    }
  }
  for (const exclusion of actualExclusions.values()) {
    if (!desiredExclusions.has(exclusion.name)) {
      warnings.push(`exclusion constraint public.${name}.${exclusion.name} is not declared`);
    }
  }
}

export function planPostgresSchema(
  resource: string,
  schema: PostgresResourceSchema,
  actual: Map<string, ActualPostgresTable>,
): PostgresSchemaPlan {
  const actions: PostgresSchemaAction[] = [];
  const warnings: string[] = [];
  const deferred: PostgresSchemaAction[] = [];

  for (const [name, table] of Object.entries(schema.tables)) {
    const current = actual.get(name);
    if (current) {
      planExistingTable(name, table, current, actions, deferred, warnings);
      continue;
    }

    actions.push(automaticAction({
      kind: 'createTable',
      sql: createPostgresTableSql(name, table),
      algorithm: 'CREATE',
      reason: `create missing table public.${name}`,
      table: name,
    }));
    if (table.comment) {
      actions.push(automaticAction({
        kind: 'setTableComment',
        sql: commentOnTableSql(name, table.comment),
        algorithm: 'TRANSACTIONAL',
        reason: `set comment on public.${name}`,
        table: name,
      }));
    }
    for (const [column, definition] of Object.entries(table.columns)) {
      if (!definition.comment) continue;
      actions.push(automaticAction({
        kind: 'setColumnComment',
        sql: commentOnColumnSql(name, column, definition.comment),
        algorithm: 'TRANSACTIONAL',
        reason: `set comment on public.${name}.${column}`,
        table: name,
      }));
    }
    for (const index of table.indexes ?? []) {
      actions.push(automaticAction({
        kind: 'addIndex',
        sql: createPostgresIndexSql(name, index, false),
        algorithm: 'CREATE',
        reason: `create ${index.name} on new table public.${name}`,
        table: name,
      }));
    }
    for (const foreignKey of table.foreignKeys ?? []) {
      deferred.push(automaticAction({
        kind: 'addForeignKey',
        sql: `ALTER TABLE ${qualifiedTable(name)} ADD ${postgresForeignKeySql(foreignKey)}`,
        algorithm: 'CREATE',
        reason: `create ${foreignKey.name} after all new tables exist`,
        table: name,
      }));
    }
  }

  actions.push(...deferred);
  return { resource, version: schema.version, actions, warnings };
}
