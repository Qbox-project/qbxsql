import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

/** Run production SQLite in Node, even though the surrounding test runner is Bun. */
export async function runNodeFixture(fixture: string, timeout = 30_000): Promise<string> {
  const root = path.resolve(import.meta.dir, '../..');
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'qbxsql-native-test-'));
  try {
    const output = path.join(temporary, 'fixture.cjs');
    const worker = path.join(temporary, 'sqlite-worker.cjs');
    await Promise.all([
      build({ entryPoints: [path.resolve(root, fixture)], outfile: output, bundle: true, platform: 'node', target: 'node22', format: 'cjs', logLevel: 'silent' }),
      build({ entryPoints: [path.join(root, 'src/sqlite/worker.ts')], outfile: worker, bundle: true, platform: 'node', target: 'node22', format: 'cjs', logLevel: 'silent' }),
    ]);
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(process.env.QBXSQL_NODE_BINARY ?? 'node', ['--no-warnings', output], {
        cwd: root,
        env: { ...process.env, QBXSQL_SQLITE_WORKER: worker, QBXSQL_SQLITE_TEST_ROOT: temporary },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let result = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error(`Native SQLite fixture timed out after ${timeout}ms.\n${result}`)); }, timeout);
      child.stdout.on('data', (data: Buffer) => { result += data.toString(); });
      child.stderr.on('data', (data: Buffer) => { result += data.toString(); });
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(result);
        else reject(new Error(`Native SQLite fixture failed (${code}).\n${result}`));
      });
    });
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
