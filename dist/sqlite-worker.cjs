"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// src/sqlite/worker.ts
var import_node_fs = require("node:fs");
var import_node_path = require("node:path");
var import_node_worker_threads = require("node:worker_threads");

// src/core/sqlite-parameters.ts
var maximumParameters = 32766;
var maximumBlobBytes = 16 * 1024 * 1024;
function invalid(message) {
  throw Object.assign(new Error(message), { code: "QBXSQL_SQLITE_QUERY_INVALID" });
}
__name(invalid, "invalid");
function inspectSqliteStatement(sql) {
  if (typeof sql !== "string" || sql.includes("\0")) {
    invalid("SQLite query must be a string without NUL bytes.");
  }
  const tokens = [];
  let depth = 0;
  let ended = false;
  let parameterCount = 0;
  for (let index = 0; index < sql.length; ) {
    const char = sql[index];
    const next = sql[index + 1];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === "-" && next === "-") {
      const end = sql.indexOf("\n", index + 2);
      index = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = sql.indexOf("*/", index + 2);
      if (end === -1) invalid("Unterminated SQLite SQL comment.");
      index = end + 2;
      continue;
    }
    if (ended) invalid("SQLite queries must contain exactly one statement.");
    if (char === ";") {
      ended = true;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      const closing = char === "[" ? "]" : char;
      const kind = char === "'" ? "string" : "identifier";
      let value = "";
      let closed = false;
      for (index += 1; index < sql.length; index += 1) {
        const current = sql[index];
        if (current !== closing) {
          value += current;
          continue;
        }
        if (closing !== "]" && sql[index + 1] === closing) {
          value += closing;
          index += 1;
          continue;
        }
        index += 1;
        closed = true;
        break;
      }
      if (!closed) invalid("Unterminated SQLite quoted value or identifier.");
      tokens.push({ text: value, kind, depth });
      continue;
    }
    if (char === "?") {
      if (next === "?" || next !== void 0 && /[0-9]/.test(next)) {
        invalid("SQLite queries use anonymous ? parameters; ?? and numbered parameters are unsupported.");
      }
      parameterCount += 1;
      if (parameterCount > maximumParameters) invalid("Too many SQLite parameters.");
    } else if ((char === ":" || char === "@" || char === "$") && next && /[\p{L}\p{N}_]/u.test(next)) {
      invalid("SQLite queries use anonymous ? parameters; named parameters are unsupported.");
    }
    if (/[\p{L}_]/u.test(char)) {
      const start = index;
      while (index < sql.length && /[\p{L}\p{N}_$]/u.test(sql[index])) index += 1;
      tokens.push({ text: sql.slice(start, index), kind: "word", depth });
      continue;
    }
    if (char === ")") depth -= 1;
    tokens.push({ text: char, kind: "symbol", depth });
    if (char === "(") depth += 1;
    index += 1;
  }
  const first = tokens[0];
  if (!first || first.kind !== "word") invalid("SQLite query must contain one SQL statement.");
  let operationIndex = 0;
  if (first.text.toUpperCase() === "WITH") {
    operationIndex = tokens.findIndex((token, index) => index > 0 && token.depth === 0 && token.kind === "word" && /^(SELECT|INSERT|UPDATE|DELETE|REPLACE)$/i.test(token.text));
    if (operationIndex < 0) invalid("SQLite WITH must end in SELECT, INSERT, UPDATE, DELETE, or REPLACE.");
  }
  const command = tokens[operationIndex].text.toUpperCase();
  if (![
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "REPLACE",
    "CREATE",
    "ALTER",
    "DROP",
    "EXPLAIN",
    "PRAGMA",
    "ANALYZE",
    "REINDEX"
  ].includes(command)) {
    invalid(`SQLite ${command} is unsupported; use the transaction and backup APIs for managed operations.`);
  }
  if (command === "CREATE" && tokens.some((token) => token.kind === "word" && token.depth === 0 && token.text.toUpperCase() === "TRIGGER")) {
    invalid("CREATE TRIGGER is not supported by the single-statement SQLite API.");
  }
  if (command === "PRAGMA") validatePragma(tokens);
  const info = { command, parameterCount, upsert: false };
  if (command !== "INSERT" && command !== "REPLACE") return info;
  const into = tokens.findIndex((token, index) => index > operationIndex && token.depth === 0 && token.kind === "word" && token.text.toUpperCase() === "INTO");
  const table = tokens[into + 1];
  if (into !== -1 && table && (table.kind === "word" || table.kind === "identifier")) {
    if (tokens[into + 2]?.text === ".") {
      const name = tokens[into + 3];
      if (name && (name.kind === "word" || name.kind === "identifier")) {
        info.insertTable = { schema: table.text, name: name.text };
      }
    } else {
      info.insertTable = { name: table.text };
    }
  }
  info.upsert = tokens.some((token, index) => token.depth === 0 && token.kind === "word" && token.text.toUpperCase() === "DO" && tokens[index + 1]?.text.toUpperCase() === "UPDATE");
  return info;
}
__name(inspectSqliteStatement, "inspectSqliteStatement");
function validatePragma(tokens) {
  let index = 1;
  let name = tokens[index]?.text.toLowerCase();
  if (tokens[index + 1]?.text === ".") {
    if (name !== "main" && name !== "temp") invalid("Only main/temp SQLite PRAGMA schemas are supported.");
    index += 2;
    name = tokens[index]?.text.toLowerCase();
  }
  const settings = /* @__PURE__ */ new Set([
    "foreign_keys",
    "journal_mode",
    "synchronous",
    "busy_timeout",
    "user_version",
    "schema_version",
    "page_count",
    "freelist_count",
    "page_size",
    "database_list",
    "compile_options"
  ]);
  const introspection = /* @__PURE__ */ new Set([
    "table_info",
    "table_xinfo",
    "table_list",
    "index_list",
    "index_info",
    "index_xinfo",
    "foreign_key_list",
    "foreign_key_check",
    "integrity_check",
    "quick_check"
  ]);
  if (!name || !settings.has(name) && !introspection.has(name)) {
    invalid(`SQLite PRAGMA '${name ?? ""}' is not allowed.`);
  }
  const remaining = tokens.slice(index + 1);
  if (settings.has(name) && remaining.length !== 0) {
    invalid(`SQLite PRAGMA '${name}' is read-only through the query API.`);
  }
  if (remaining.length && (remaining[0]?.text !== "(" || remaining.at(-1)?.text !== ")" || remaining.some((token) => token.text === "="))) {
    invalid("SQLite introspection PRAGMA arguments must use parentheses.");
  }
}
__name(validatePragma, "validatePragma");

// src/sqlite/worker.ts
if (!import_node_worker_threads.parentPort) throw new Error("The SQLite worker must run in a worker thread.");
var port = import_node_worker_threads.parentPort;
var handles = /* @__PURE__ */ new Map();
var sqliteReady = import("node:sqlite").then((sqlite) => {
  if (typeof sqlite.DatabaseSync !== "function") throw new Error("DatabaseSync is unavailable.");
  return sqlite;
}).catch((cause) => {
  throw Object.assign(new Error(
    `SQLite requires FXServer Node 22 with node:sqlite enabled. ${cause instanceof Error ? cause.message : String(cause)}`
  ), { code: "QBXSQL_SQLITE_UNAVAILABLE" });
});
void sqliteReady.catch(() => {
});
function serialize(value) {
  if (value === null || value === void 0) return null;
  if (typeof value === "bigint") {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(value) : value.toString();
  }
  if (value instanceof Uint8Array) return [...value];
  if (Array.isArray(value)) return value.map(serialize);
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, serialize(entry)]));
  }
  return value;
}
__name(serialize, "serialize");
function bindings(values) {
  return values.map((value) => {
    if (value === null || value === void 0) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    if (value instanceof Date) {
      const timestamp = value.getTime();
      if (!Number.isFinite(timestamp)) throw new TypeError("Invalid SQLite date parameter.");
      return timestamp;
    }
    if (value instanceof Uint8Array) {
      return value.byteLength === 0 ? Buffer.alloc(1).subarray(0, 0) : value;
    }
    if (typeof value === "string" || typeof value === "bigint") return value;
    if (typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) return value;
    throw new TypeError("SQLite parameters must be finite scalar values, signed 64-bit integers, or binary data. Encode JSON explicitly.");
  });
}
__name(bindings, "bindings");
function isRowidInsert(database, info) {
  if (!info.insertTable || info.upsert) return false;
  const { name, schema } = info.insertTable;
  const tables = database.prepare("PRAGMA table_list").all();
  const table = schema ? tables.find((entry) => String(entry.schema).toLowerCase() === schema.toLowerCase() && String(entry.name).toLowerCase() === name.toLowerCase()) : tables.find((entry) => entry.schema === "temp" && String(entry.name).toLowerCase() === name.toLowerCase()) ?? tables.find((entry) => entry.schema === "main" && String(entry.name).toLowerCase() === name.toLowerCase());
  return !!table && table.type !== "view" && Number(table.wr) === 0;
}
__name(isRowidInsert, "isRowidInsert");
function query(database, sql, parameters) {
  const info = inspectSqliteStatement(sql);
  if (parameters.length !== info.parameterCount) {
    throw new Error(`Expected ${info.parameterCount} SQLite parameters, received ${parameters.length}.`);
  }
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  const fields = statement.columns().map((column) => ({
    name: column.name,
    ...column.table ? { table: column.table } : {},
    ...column.database ? { schema: column.database } : {}
  }));
  const values = bindings(parameters);
  const dml = ["INSERT", "REPLACE", "UPDATE", "DELETE"].includes(info.command);
  let rows = [];
  let changes = 0;
  let inserted = null;
  if (fields.length > 0) {
    rows = statement.all(...values);
    if (dml) {
      const metadata = database.prepare("SELECT changes() AS changes, last_insert_rowid() AS inserted");
      metadata.setReadBigInts(true);
      const result = metadata.get();
      changes = result.changes;
      inserted = result.inserted;
    }
  } else {
    const result = statement.run(...values);
    if (dml) {
      changes = result.changes;
      inserted = result.lastInsertRowid;
    }
  }
  const insertId = (info.command === "INSERT" || info.command === "REPLACE") && changes !== 0 && changes !== 0n && isRowidInsert(database, info) ? serialize(inserted) : null;
  return {
    rows: serialize(rows),
    fields,
    affectedRows: Number(changes),
    changedRows: Number(changes),
    insertId,
    warningStatus: null,
    hasResultSetHeader: false,
    command: info.command
  };
}
__name(query, "query");
async function handle(request) {
  const sqlite = await sqliteReady;
  if (request.operation === "open") {
    if (!handles.has(request.filename)) {
      if (!Number.isSafeInteger(request.busyTimeout) || request.busyTimeout < 0 || !["FULL", "NORMAL"].includes(request.synchronous ?? "")) {
        throw new TypeError("Invalid SQLite initialization options.");
      }
      (0, import_node_fs.mkdirSync)((0, import_node_path.dirname)(request.filename), { recursive: true });
      const database3 = new sqlite.DatabaseSync(request.filename, {
        enableForeignKeyConstraints: true,
        enableDoubleQuotedStringLiterals: false,
        allowExtension: false,
        timeout: request.busyTimeout
      });
      try {
        if (typeof database3.prepare("SELECT 1").columns !== "function" || typeof sqlite.backup !== "function" || typeof database3.isTransaction !== "boolean") {
          throw Object.assign(new Error("SQLite requires Node 22.16 or newer."), { code: "QBXSQL_SQLITE_UNAVAILABLE" });
        }
        database3.exec(`PRAGMA busy_timeout=${request.busyTimeout}`);
        const journal = database3.prepare("PRAGMA journal_mode=WAL").get();
        if (String(journal?.journal_mode).toLowerCase() !== "wal") {
          throw new Error("SQLite could not enable WAL journaling for this database file.");
        }
        database3.exec(`PRAGMA synchronous=${request.synchronous}`);
        database3.exec("PRAGMA foreign_keys=ON");
        database3.exec("PRAGMA trusted_schema=OFF");
        handles.set(request.filename, { database: database3, transaction: false });
      } catch (error) {
        database3.close();
        throw error;
      }
    }
    const database2 = handles.get(request.filename).database;
    return { version: String(database2.prepare("SELECT sqlite_version() AS version").get().version) };
  }
  const handle2 = handles.get(request.filename);
  if (!handle2) {
    if (request.operation === "close" || request.operation === "rollback") return;
    throw Object.assign(new Error("SQLite file is not open."), { code: "QBXSQL_SQLITE_NOT_OPEN" });
  }
  const database = handle2.database;
  if (handle2.transaction && !database.isTransaction && (request.operation === "query" || request.operation === "begin" || request.operation === "commit")) {
    throw Object.assign(new Error("SQLite rolled back the transaction; no further statements or commit are allowed."), {
      code: "QBXSQL_SQLITE_TRANSACTION_ABORTED"
    });
  }
  switch (request.operation) {
    case "query":
      return query(database, request.sql, request.parameters ?? []);
    case "begin":
      database.exec("BEGIN IMMEDIATE");
      handle2.transaction = true;
      return;
    case "commit":
      database.exec("COMMIT");
      handle2.transaction = false;
      return;
    case "rollback":
      if (database.isTransaction) database.exec("ROLLBACK");
      handle2.transaction = false;
      return;
    case "close":
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
      handles.delete(request.filename);
      return;
    case "backup": {
      if (handle2.transaction) throw new Error("SQLite backup cannot run inside an active transaction.");
      if (!request.destination) throw new TypeError("SQLite backup destination is required.");
      const destination = (0, import_node_path.resolve)(request.destination);
      const same = process.platform === "win32" ? destination.toLowerCase() === request.filename.toLowerCase() : destination === request.filename;
      if (same) throw new Error("SQLite backup destination must be a new file.");
      (0, import_node_fs.mkdirSync)((0, import_node_path.dirname)(destination), { recursive: true });
      (0, import_node_fs.closeSync)((0, import_node_fs.openSync)(destination, "wx"));
      try {
        await sqlite.backup(database, destination);
      } catch (error) {
        try {
          (0, import_node_fs.unlinkSync)(destination);
        } catch {
        }
        throw error;
      }
      return;
    }
  }
}
__name(handle, "handle");
var sqliteCodes = {
  5: "SQLITE_BUSY",
  6: "SQLITE_LOCKED",
  7: "SQLITE_NOMEM",
  8: "SQLITE_READONLY",
  9: "SQLITE_INTERRUPT",
  10: "SQLITE_IOERR",
  11: "SQLITE_CORRUPT",
  13: "SQLITE_FULL",
  14: "SQLITE_CANTOPEN",
  17: "SQLITE_SCHEMA",
  18: "SQLITE_TOOBIG",
  19: "SQLITE_CONSTRAINT",
  20: "SQLITE_MISMATCH",
  21: "SQLITE_MISUSE",
  23: "SQLITE_AUTH",
  25: "SQLITE_RANGE",
  26: "SQLITE_NOTADB"
};
port.on("message", (request) => {
  void handle(request).then(
    (result) => port.postMessage({ id: request.id, result }),
    (error) => {
      const source = error && typeof error === "object" ? error : {};
      const sqliteCode = typeof source.errcode === "number" ? source.errcode : void 0;
      port.postMessage({
        id: request.id,
        error: {
          message: error instanceof Error ? error.message : String(error),
          code: sqliteCode !== void 0 ? sqliteCodes[sqliteCode & 255] ?? "SQLITE_ERROR" : typeof source.code === "string" ? source.code : "QBXSQL_SQLITE_ERROR",
          ...sqliteCode === void 0 ? {} : { sqliteCode }
        }
      });
    }
  );
});
//# sourceMappingURL=sqlite-worker.cjs.map
