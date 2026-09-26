import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { SqliteStorage, validateSqliteResource } from '../../src/sqlite/storage.js';

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'qbxsql-storage-'));
  directories.push(root);
  return { root, runtime: { resourcePath: (resource: string) => path.join(root, resource) } };
}

describe('resource-owned SQLite storage', () => {
  test('provisions separate directories and preserves an existing database', async () => {
    const { root, runtime } = await fixture();
    const storage = new SqliteStorage('sqlite:@qbxsql_data/{resource}/main.sqlite', runtime);
    const admin = await storage.prepare('qbx_adminmenu');
    const garages = await storage.prepare('qbx_garages');
    expect(admin).toBe(path.join(root, 'qbxsql_data', 'qbx_adminmenu', 'main.sqlite'));
    expect(garages).not.toBe(admin);
    await writeFile(admin, 'existing persistent data');
    expect(await storage.prepare('qbx_adminmenu')).toBe(admin);
    expect(await readFile(admin, 'utf8')).toBe('existing persistent data');
  });

  test('resolves resource-local storage using the owning resource mount', async () => {
    const { root, runtime } = await fixture();
    const storage = new SqliteStorage('sqlite:resource:data/main.sqlite', runtime);
    expect(await storage.prepare('qbx_adminmenu')).toBe(path.join(root, 'qbx_adminmenu', 'data', 'main.sqlite'));
  });

  test('rejects shared paths, ambiguous templates and paths outside resource storage', () => {
    for (const connectionString of [
      'sqlite:/tmp/main.sqlite', 'sqlite:@qbxsql_data/main.sqlite',
      'sqlite:@qbxsql_data/{resource}/../main.sqlite',
      'sqlite:@qbxsql_data/{resource}\\main.sqlite',
      'sqlite:@qbxsql_data/{resource}/{resource}.sqlite',
      'sqlite:@qbxsql_data/{resource}/con.sqlite',
      'sqlite:resource:../main.sqlite', 'sqlite:resource:data/main.sqlite?mode=ro',
      'sqlite:resource:{resource}.sqlite', 'sqlite:resource:C:/main.sqlite',
    ]) expect(() => new SqliteStorage(connectionString, { resourcePath: () => '/data' })).toThrow();
  });

  test('rejects nonportable owners and unavailable storage resources', () => {
    for (const owner of ['../other', 'a/b', '', 'con', 'LPT1', 'space name', 'a.b']) expect(() => validateSqliteResource(owner)).toThrow();
    const storage = new SqliteStorage('sqlite:@qbxsql_data/{resource}/main.sqlite', { resourcePath: () => null });
    expect(() => storage.resolve('qbx_adminmenu')).toThrow('storage resource');
  });

  test('rejects a directory in place of a database or journal', async () => {
    const { runtime } = await fixture();
    const storage = new SqliteStorage('sqlite:@qbxsql_data/{resource}/main.sqlite', runtime);
    const file = await storage.prepare('qbx_adminmenu');
    await mkdir(file + '-wal');
    await expect(storage.prepare('qbx_adminmenu')).rejects.toThrow('journal');
    const other = await storage.prepare('qbx_garages');
    await mkdir(other);
    await expect(storage.prepare('qbx_garages')).rejects.toThrow('regular file');
  });

  test('refuses linked storage roots and linked owner directories', async () => {
    const { root, runtime } = await fixture();
    const target = path.join(root, 'persistent');
    await mkdir(target);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(target, path.join(root, 'linked_data'), linkType);
    const linkedRoot = new SqliteStorage('sqlite:@linked_data/{resource}/main.sqlite', runtime);
    await expect(linkedRoot.prepare('qbx_adminmenu')).rejects.toThrow('symlinks or junctions');

    await mkdir(path.join(root, 'qbxsql_data'));
    await symlink(target, path.join(root, 'qbxsql_data', 'qbx_adminmenu'), linkType);
    const linkedOwner = new SqliteStorage('sqlite:@qbxsql_data/{resource}/main.sqlite', runtime);
    await expect(linkedOwner.prepare('qbx_adminmenu')).rejects.toThrow('symlinks or junctions');
  });
});
