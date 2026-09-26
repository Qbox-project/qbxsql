import { expect, test } from 'bun:test';
import { runNodeFixture } from '../helpers/run-node-fixture.js';

test('SQLite-only startup, independent backend failures and disabled exports use production wiring', async () => {
  expect(await runNodeFixture('tests/fixtures/sqlite-wiring.ts')).toContain('SQLite startup wiring passed');
}, 40_000);
