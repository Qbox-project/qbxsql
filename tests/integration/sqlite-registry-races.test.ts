import { expect, test } from 'bun:test';
import { runNodeFixture } from '../helpers/run-node-fixture.js';

test('native SQLite registry survives startup, shutdown and resource generation races', async () => {
  expect(await runNodeFixture('tests/fixtures/sqlite-registry-races.ts')).toContain('SQLite registry races passed');
}, 40_000);
