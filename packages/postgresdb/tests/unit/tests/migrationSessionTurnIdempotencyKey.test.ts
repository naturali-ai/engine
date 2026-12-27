import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import {
  columnType,
  createDatabase,
  dropDatabase,
  selectRows,
} from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_session_turn_key_${process.pid}`;
const NAME = '2026-12-27-session-turn-idempotency-key';

const COLUMNS = [
  ['sessions', 'generating_idempotency_key'],
  ['conversation_messages', 'generation_public_id'],
  ['generations', 'session_idempotency_key'],
] as const;

describe(NAME, () => {
  let client: Sequelize;

  const run = () => {
    return createMigrationRunner({
      migrations: MIGRATIONS,
      sequelize: client,
      log: () => {
        return undefined;
      },
    }).run({ names: [NAME] });
  };

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    for (const [table] of COLUMNS) {
      await client.query(`
        CREATE TABLE ${table} (id serial PRIMARY KEY);
        INSERT INTO ${table} DEFAULT VALUES;
      `);
    }
    await run();
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test.each(COLUMNS)(
    'adds %s.%s, null on the rows there',
    async (table, column) => {
      expect(await columnType({ client, table, column })).toBe(
        'character varying'
      );
      expect(
        await selectRows({ client, sql: `SELECT ${column} FROM ${table}` })
      ).toEqual([{ [column]: null }]);
    }
  );

  test('a second run is a no-op', async () => {
    await expect(run()).resolves.not.toThrow();
  });
});
