import { expect, test } from 'bun:test';
import { runNodeFixture } from '../helpers/run-node-fixture.js';

test('native SQLite schema: provisioning, migrations, ownership, adoption, rollback and concurrency', async () => {
  const output = await runNodeFixture('tests/fixtures/sqlite-schema.ts');
  expect(output).toContain('pass 22');
  expect(output).toContain('fail 0');
}, 40_000);
