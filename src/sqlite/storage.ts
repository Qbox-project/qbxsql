import path from 'node:path';
import { lstatSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';

export interface SqliteStorageRuntime {
  resourcePath(resource: string): string | null;
}

export function sqliteError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function validateSqliteResource(resource: string): void {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(resource) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(resource)) {
    throw sqliteError('QBXSQL_SQLITE_INVALID_RESOURCE', 'SQLite requires a portable resource name containing letters, digits, underscores or hyphens.');
  }
}

/** Storage paths are administrator configuration, never query arguments. */
export class SqliteStorage {
  private readonly mount: string | null;
  private readonly relative: string;

  public constructor(connectionString: string, private readonly runtime: SqliteStorageRuntime) {
    const local = /^sqlite:resource:(.+)$/.exec(connectionString);
    const managed = /^sqlite:@([A-Za-z0-9_-]+)\/(.+)$/.exec(connectionString);
    if (local) {
      this.mount = null;
      this.relative = local[1]!;
      if (this.relative.includes('{resource}')) throw sqliteError('QBXSQL_SQLITE_INVALID_STORAGE', 'Resource-local SQLite paths must not contain a resource placeholder.');
    } else if (managed) {
      this.mount = managed[1]!;
      validateSqliteResource(this.mount);
      this.relative = managed[2]!;
      if (this.relative.split('{resource}').length !== 2) throw sqliteError('QBXSQL_SQLITE_INVALID_STORAGE', 'Managed SQLite paths must contain exactly one {resource} placeholder.');
    } else {
      throw sqliteError('QBXSQL_SQLITE_INVALID_STORAGE', 'Use sqlite:@qbxsql_data/{resource}/main.sqlite or sqlite:resource:data/main.sqlite.');
    }
    const checked = this.relative.replace('{resource}', 'resource');
    if (!checked.endsWith('.sqlite') || checked.split('/').some((part) => !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part) || part.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
      throw sqliteError('QBXSQL_SQLITE_INVALID_STORAGE', 'SQLite paths must be relative portable paths ending in .sqlite; traversal, backslashes, URLs and device names are not allowed.');
    }
  }

  public resolve(resource: string): { filename: string; root: string; mount: string } {
    validateSqliteResource(resource);
    const mount = this.mount ?? resource;
    const resourcePath = this.runtime.resourcePath(mount);
    if (!resourcePath) throw sqliteError('QBXSQL_SQLITE_STORAGE_UNAVAILABLE', `SQLite storage resource '${mount}' is unavailable. Install and start the configured storage resource.`);
    const root = path.resolve(resourcePath);
    const filename = path.resolve(root, this.relative.replace('{resource}', resource));
    const relative = path.relative(root, filename);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw sqliteError('QBXSQL_SQLITE_INVALID_STORAGE', 'SQLite database path escapes its storage resource.');
    return { filename, root, mount };
  }

  /** Refuse links, including pre-existing database/WAL files, before opening. */
  public async prepare(resource: string): Promise<string> {
    const { filename, root } = this.resolve(resource);
    const segments = path.relative(root, filename).split(path.sep);
    let current = root;
    for (let index = -1; index < segments.length; index += 1) {
      if (index >= 0) current = path.join(current, segments[index]!);
      // Missing files are normal on first use. Enhanced reports even handled
      // rejected fs promises as uncaught errors; avoid creating one for ENOENT.
      const entry = lstatSync(current, { throwIfNoEntry: false });
      if (entry?.isSymbolicLink()) throw sqliteError('QBXSQL_SQLITE_INVALID_STORAGE', 'SQLite storage cannot use symlinks or junctions.');
      if (entry && index < segments.length - 1 && !entry.isDirectory()) throw sqliteError('QBXSQL_SQLITE_INVALID_STORAGE', 'SQLite storage parent must be a directory.');
      if (entry && index === segments.length - 1 && !entry.isFile()) throw sqliteError('QBXSQL_SQLITE_INVALID_STORAGE', 'SQLite database must be a regular file.');
    }
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const entry = lstatSync(filename + suffix, { throwIfNoEntry: false });
      if (entry && (!entry.isFile() || entry.isSymbolicLink())) throw sqliteError('QBXSQL_SQLITE_INVALID_STORAGE', 'SQLite journal must be a regular file.');
    }
    await mkdir(path.dirname(filename), { recursive: true });
    return filename;
  }
}
