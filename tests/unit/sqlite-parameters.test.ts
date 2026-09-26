import { describe, expect, test } from 'bun:test';
import { inspectSqliteStatement, normalizeSqliteParameters } from '../../src/core/sqlite-parameters.js';
import type { SqlParameters } from '../../src/core/types.js';

describe('SQLite statement validation and parameters', () => {
  test('accepts anonymous parameters, comments, quoted semicolons, and one trailing semicolon', () => {
    const sql = `SELECT ';?', "quoted?", [column?], \`other?\`, ? -- ? no whitespace required\n /* ? */; -- tail`;
    expect(normalizeSqliteParameters(sql, [7])).toEqual([sql, [7]]);
  });

  test('uses SQLite quotes rather than MySQL backslash escaping', () => {
    expect(normalizeSqliteParameters("SELECT '\\', ?", [3])[1]).toEqual([3]);
    expect(normalizeSqliteParameters("SELECT 'it''s ?', ?", [4])[1]).toEqual([4]);
  });

  test('normalizes sparse Lua numeric tables and null parameters', () => {
    expect(normalizeSqliteParameters('SELECT ?, ?, ?', { 1: 'a', 3: 'c' })[1]).toEqual(['a', null, 'c']);
    expect(normalizeSqliteParameters('SELECT ?, ?, ?', { 0: 'a', 2: 'c' })[1]).toEqual(['a', null, 'c']);
    expect(normalizeSqliteParameters('SELECT ?, ?', [1])[1]).toEqual([1, null]);
    expect(normalizeSqliteParameters('SELECT ?, ?')[1]).toEqual([null, null]);
  });

  test('rejects extra, named, numbered, and identifier parameters', () => {
    for (const sql of ['SELECT ?1', 'SELECT ??', 'SELECT :name', 'SELECT @name', 'SELECT $name']) {
      expect(() => normalizeSqliteParameters(sql, [1])).toThrow();
    }
    expect(() => normalizeSqliteParameters('SELECT ?', [1, 2])).toThrow('Expected 1');
    expect(() => normalizeSqliteParameters('SELECT 1', [1])).toThrow('Expected 0');
    expect(() => normalizeSqliteParameters('SELECT ?', { 2: 1 })).toThrow('Expected 1');
    expect(() => normalizeSqliteParameters('SELECT ?', { name: 1 })).toThrow('numeric-keyed');
  });

  test('rejects non-scalar JSON and unsafe numbers without implicit conversion', () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1,
      [1, 2], { json: true }, new Date('invalid'), 1n << 63n]) {
      expect(() => normalizeSqliteParameters('SELECT ?', [value] as SqlParameters)).toThrow();
    }
    expect(normalizeSqliteParameters('SELECT ?, ?, ?', [true, Buffer.from([1, 2]), (1n << 63n) - 1n])[1])
      .toEqual([true, Buffer.from([1, 2]), (1n << 63n) - 1n]);
  });

  test('accepts explicit Lua blobs without treating arbitrary arrays as binary', () => {
    expect(normalizeSqliteParameters('SELECT ?', [{ __qbxsql_sqlite_blob: [0, 128, 255] }])[1])
      .toEqual([Buffer.from([0, 128, 255])]);
    expect(normalizeSqliteParameters('SELECT ?', [{ __qbxsql_sqlite_blob: { 1: 0, 2: 255 } }])[1])
      .toEqual([Buffer.from([0, 255])]);
    expect(normalizeSqliteParameters('SELECT ?', { __qbxsql_sqlite_blob: {} })[1])
      .toEqual([Buffer.alloc(0)]);
    for (const value of [{ __qbxsql_sqlite_blob: [256] }, { __qbxsql_sqlite_blob: [-1] },
      { __qbxsql_sqlite_blob: [1.5] }, { __qbxsql_sqlite_blob: { 1: 1, 3: 3 } },
      { __qbxsql_sqlite_blob: [1], other: 2 }, { __qbxsql_sqlite_blob: 'abc' }]) {
      expect(() => normalizeSqliteParameters('SELECT ?', [value])).toThrow();
    }
  });

  test('rejects every additional statement, even after comments', () => {
    for (const sql of ['SELECT 1; SELECT 2', 'SELECT 1; /* comment */ DROP TABLE x',
      'SELECT 1;;', '; SELECT 1', 'SELECT 1\0; DROP TABLE x', 'SELECT 1; -- comment\n SELECT 2']) {
      expect(() => inspectSqliteStatement(sql)).toThrow();
    }
  });

  test('rejects unterminated quotes and comments', () => {
    for (const sql of ["SELECT 'unfinished", 'SELECT "unfinished', 'SELECT [unfinished', 'SELECT 1 /*']) {
      expect(() => inspectSqliteStatement(sql)).toThrow('Unterminated');
    }
  });

  test('reserves transactions, attached files and backup operations for managed APIs', () => {
    for (const sql of ['BEGIN', 'BEGIN IMMEDIATE', 'COMMIT', 'END', 'ROLLBACK', 'SAVEPOINT x',
      'RELEASE x', "ATTACH DATABASE 'other.db' AS other", 'DETACH other', 'VACUUM',
      "VACUUM INTO 'other.db'"]) {
      expect(() => inspectSqliteStatement(sql)).toThrow('unsupported');
    }
  });

  test('allows schema introspection but prevents PRAGMA settings changes', () => {
    for (const sql of ['PRAGMA main.table_xinfo("table")', "PRAGMA foreign_key_list('table')",
      'PRAGMA index_xinfo(index_name)', 'PRAGMA foreign_key_check', 'PRAGMA quick_check',
      'PRAGMA journal_mode', 'PRAGMA foreign_keys']) {
      expect(inspectSqliteStatement(sql).command).toBe('PRAGMA');
    }
    for (const sql of ['PRAGMA foreign_keys=OFF', 'PRAGMA foreign_keys(0)', 'PRAGMA journal_mode(DELETE)',
      'PRAGMA writable_schema=ON', 'PRAGMA trusted_schema=ON', 'PRAGMA user_version=2']) {
      expect(() => inspectSqliteStatement(sql)).toThrow();
    }
  });

  test('identifies CTE writes, schema-qualified quoted targets, and upserts', () => {
    expect(inspectSqliteStatement(`WITH x AS (SELECT ?) INSERT INTO main."items" SELECT * FROM x RETURNING id`))
      .toMatchObject({ command: 'INSERT', parameterCount: 1, insertTable: { schema: 'main', name: 'items' }, upsert: false });
    expect(inspectSqliteStatement(`INSERT INTO items VALUES (?) ON CONFLICT(id) DO UPDATE SET id = excluded.id`))
      .toMatchObject({ command: 'INSERT', upsert: true });
    expect(inspectSqliteStatement(`WITH RECURSIVE x(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM x WHERE n<2) SELECT * FROM x`).command)
      .toBe('SELECT');
  });
});
