import type { SqlParameter, SqlParameters } from './types.js';

const maximumParameters = 32_766;
const blobTag = '__qbxsql_sqlite_blob';
const maximumBlobBytes = 16 * 1024 * 1024;

function taggedBlob(value: unknown): Buffer | null {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, blobTag)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 1) invalid('SQLite blob parameters must contain only the binary tag.');
  const bytes = record[blobTag];
  if (!bytes || typeof bytes !== 'object') invalid('SQLite.blob requires an array of bytes.');
  const keys = Object.keys(bytes);
  if (keys.length > maximumBlobBytes) invalid('SQLite blob parameters cannot exceed 16 MiB.');
  const array = Array.isArray(bytes);
  const length = array ? bytes.length : keys.length;
  if (length > maximumBlobBytes || keys.length !== length) invalid('SQLite blob bytes must be a contiguous array.');
  const base = array || Object.hasOwn(bytes, '0') ? 0 : 1;
  if (keys.some((key) => !/^(0|[1-9]\d*)$/.test(key))) invalid('SQLite blob bytes must have numeric keys.');
  const result = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) {
    const byte = (bytes as Record<string, unknown>)[String(index + base)];
    if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) {
      invalid('SQLite blob bytes must be contiguous integer values from 0 to 255.');
    }
    result[index] = byte;
  }
  return result;
}

interface Token {
  text: string;
  kind: 'word' | 'identifier' | 'string' | 'symbol';
  depth: number;
}

export interface SqliteStatementInfo {
  command: string;
  parameterCount: number;
  insertTable?: { schema?: string; name: string };
  upsert: boolean;
}

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: 'QBXSQL_SQLITE_QUERY_INVALID' });
}

/**
 * Deliberately supports one native SQLite statement and anonymous ? bindings.
 * This is an API guard, not a security sandbox for hostile SQL/resources.
 */
export function inspectSqliteStatement(sql: string): SqliteStatementInfo {
  if (typeof sql !== 'string' || sql.includes('\0')) {
    invalid('SQLite query must be a string without NUL bytes.');
  }
  const tokens: Token[] = [];
  let depth = 0;
  let ended = false;
  let parameterCount = 0;
  for (let index = 0; index < sql.length;) {
    const char = sql[index]!;
    const next = sql[index + 1];
    if (/\s/.test(char)) { index += 1; continue; }
    if (char === '-' && next === '-') {
      const end = sql.indexOf('\n', index + 2);
      index = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = sql.indexOf('*/', index + 2);
      if (end === -1) invalid('Unterminated SQLite SQL comment.');
      index = end + 2;
      continue;
    }
    if (ended) invalid('SQLite queries must contain exactly one statement.');
    if (char === ';') { ended = true; index += 1; continue; }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      const closing = char === '[' ? ']' : char;
      const kind = char === "'" ? 'string' : 'identifier';
      let value = '';
      let closed = false;
      for (index += 1; index < sql.length; index += 1) {
        const current = sql[index]!;
        if (current !== closing) { value += current; continue; }
        if (closing !== ']' && sql[index + 1] === closing) {
          value += closing;
          index += 1;
          continue;
        }
        index += 1;
        closed = true;
        break;
      }
      if (!closed) invalid('Unterminated SQLite quoted value or identifier.');
      tokens.push({ text: value, kind, depth });
      continue;
    }
    if (char === '?') {
      if (next === '?' || (next !== undefined && /[0-9]/.test(next))) {
        invalid('SQLite queries use anonymous ? parameters; ?? and numbered parameters are unsupported.');
      }
      parameterCount += 1;
      if (parameterCount > maximumParameters) invalid('Too many SQLite parameters.');
    } else if ((char === ':' || char === '@' || char === '$') && next && /[\p{L}\p{N}_]/u.test(next)) {
      invalid('SQLite queries use anonymous ? parameters; named parameters are unsupported.');
    }
    if (/[\p{L}_]/u.test(char)) {
      const start = index;
      while (index < sql.length && /[\p{L}\p{N}_$]/u.test(sql[index]!)) index += 1;
      tokens.push({ text: sql.slice(start, index), kind: 'word', depth });
      continue;
    }
    if (char === ')') depth -= 1;
    tokens.push({ text: char, kind: 'symbol', depth });
    if (char === '(') depth += 1;
    index += 1;
  }
  const first = tokens[0];
  if (!first || first.kind !== 'word') invalid('SQLite query must contain one SQL statement.');
  let operationIndex = 0;
  if (first.text.toUpperCase() === 'WITH') {
    operationIndex = tokens.findIndex((token, index) => index > 0 && token.depth === 0 &&
      token.kind === 'word' && /^(SELECT|INSERT|UPDATE|DELETE|REPLACE)$/i.test(token.text));
    if (operationIndex < 0) invalid('SQLite WITH must end in SELECT, INSERT, UPDATE, DELETE, or REPLACE.');
  }
  const command = tokens[operationIndex]!.text.toUpperCase();
  if (!['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'CREATE', 'ALTER', 'DROP',
    'EXPLAIN', 'PRAGMA', 'ANALYZE', 'REINDEX'].includes(command)) {
    invalid(`SQLite ${command} is unsupported; use the transaction and backup APIs for managed operations.`);
  }
  if (command === 'CREATE' && tokens.some((token) => token.kind === 'word' && token.depth === 0 &&
    token.text.toUpperCase() === 'TRIGGER')) {
    invalid('CREATE TRIGGER is not supported by the single-statement SQLite API.');
  }
  if (command === 'PRAGMA') validatePragma(tokens);

  const info: SqliteStatementInfo = { command, parameterCount, upsert: false };
  if (command !== 'INSERT' && command !== 'REPLACE') return info;
  const into = tokens.findIndex((token, index) => index > operationIndex && token.depth === 0 &&
    token.kind === 'word' && token.text.toUpperCase() === 'INTO');
  const table = tokens[into + 1];
  if (into !== -1 && table && (table.kind === 'word' || table.kind === 'identifier')) {
    if (tokens[into + 2]?.text === '.') {
      const name = tokens[into + 3];
      if (name && (name.kind === 'word' || name.kind === 'identifier')) {
        info.insertTable = { schema: table.text, name: name.text };
      }
    } else {
      info.insertTable = { name: table.text };
    }
  }
  info.upsert = tokens.some((token, index) => token.depth === 0 && token.kind === 'word' &&
    token.text.toUpperCase() === 'DO' && tokens[index + 1]?.text.toUpperCase() === 'UPDATE');
  return info;
}

function validatePragma(tokens: Token[]): void {
  let index = 1;
  let name = tokens[index]?.text.toLowerCase();
  if (tokens[index + 1]?.text === '.') {
    if (name !== 'main' && name !== 'temp') invalid('Only main/temp SQLite PRAGMA schemas are supported.');
    index += 2;
    name = tokens[index]?.text.toLowerCase();
  }
  const settings = new Set(['foreign_keys', 'journal_mode', 'synchronous', 'busy_timeout',
    'user_version', 'schema_version', 'page_count', 'freelist_count', 'page_size',
    'database_list', 'compile_options']);
  const introspection = new Set(['table_info', 'table_xinfo', 'table_list', 'index_list',
    'index_info', 'index_xinfo', 'foreign_key_list', 'foreign_key_check',
    'integrity_check', 'quick_check']);
  if (!name || (!settings.has(name) && !introspection.has(name))) {
    invalid(`SQLite PRAGMA '${name ?? ''}' is not allowed.`);
  }
  const remaining = tokens.slice(index + 1);
  if (settings.has(name) && remaining.length !== 0) {
    invalid(`SQLite PRAGMA '${name}' is read-only through the query API.`);
  }
  if (remaining.length && (remaining[0]?.text !== '(' || remaining.at(-1)?.text !== ')' ||
    remaining.some((token) => token.text === '='))) {
    invalid('SQLite introspection PRAGMA arguments must use parentheses.');
  }
}

export function normalizeSqliteParameters(
  query: string,
  parameters?: SqlParameters,
): [query: string, parameters: SqlParameter[]] {
  const expected = inspectSqliteStatement(query).parameterCount;
  let values: SqlParameter[];
  if (parameters === undefined || parameters === null) {
    values = [];
  } else if (Array.isArray(parameters)) {
    values = [...parameters];
  } else if (typeof parameters === 'object' && Object.hasOwn(parameters, blobTag)) {
    values = [taggedBlob(parameters)!];
  } else if (typeof parameters === 'object' && !Buffer.isBuffer(parameters) && !(parameters instanceof Date)) {
    const record = parameters as Record<string, SqlParameter>;
    const keys = Object.keys(record);
    if (keys.length > expected) invalid(`Expected ${expected} SQLite parameters, but received ${keys.length}.`);
    if (keys.some((key) => !/^(0|[1-9]\d*)$/.test(key))) {
      invalid('SQLite parameters must be an array or a numeric-keyed Lua table. Encode JSON values explicitly.');
    }
    const base = Object.hasOwn(record, '0') ? 0 : 1;
    const highest = keys.length ? Math.max(...keys.map(Number)) - base + 1 : 0;
    if (!Number.isSafeInteger(highest) || highest > expected) {
      invalid(`Expected ${expected} SQLite parameters, but received ${highest}.`);
    }
    values = Array.from({ length: highest }, (_, index) => record[String(index + base)] ?? null);
  } else {
    values = [parameters as unknown as SqlParameter];
  }
  if (values.length > expected) invalid(`Expected ${expected} SQLite parameters, but received ${values.length}.`);
  while (values.length < expected) values.push(null);
  return [query, values.map((value) => {
    if (value === undefined || value === null) return null;
    const blob = taggedBlob(value);
    if (blob !== null) return blob;
    if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
      invalid('SQLite numeric parameters must be finite and integer values must be safely representable; use bigint or text for larger integers.');
    }
    if (typeof value === 'bigint' && (value < -(1n << 63n) || value > (1n << 63n) - 1n)) {
      invalid('SQLite bigint parameters must fit a signed 64-bit integer.');
    }
    if (value instanceof Date && !Number.isFinite(value.getTime())) invalid('Invalid SQLite date parameter.');
    if (typeof value === 'object' && !Buffer.isBuffer(value) && !(value instanceof Date)) {
      invalid('SQLite values must be scalar, Buffer, or Date; encode JSON explicitly.');
    }
    return value;
  })];
}
