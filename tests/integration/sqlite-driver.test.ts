import { expect, test } from 'bun:test';
import { runNodeFixture } from '../helpers/run-node-fixture.js';

test('SQLite driver uses native Node workers with persistent files and isolated leases', async () => {
  expect(await runNodeFixture('tests/fixtures/sqlite-driver.ts')).toContain('sqlite-driver-native-ok');
}, 30_000);
