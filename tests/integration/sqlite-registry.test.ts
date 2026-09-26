import { expect, test } from 'bun:test';
import { runNodeFixture } from '../helpers/run-node-fixture.js';

test('native resource-owned SQLite lifecycle, provisioning, isolation and backups', async () => {
  expect(await runNodeFixture('tests/fixtures/sqlite-registry.ts')).toContain('SQLite registry lifecycle, isolation, schema and backup passed');
}, 40_000);
