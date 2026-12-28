import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_names_erasable_${process.pid}`;
const NAME = '2026-12-28-stop-and-hold-names-erasable';

const run = (client: Sequelize) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: client,
    log: () => {
      return undefined;
    },
  }).run({ names: [NAME] });
};

describe(NAME, () => {
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('lets the names go, and nothing else', async () => {
    for (const table of ['action_stops', 'legal_holds']) {
      await client.query(`
        CREATE TABLE ${table} (id integer PRIMARY KEY, reason text NOT NULL,
          created_by json NOT NULL, created_at timestamptz NOT NULL);
        INSERT INTO ${table} VALUES (1, 'why', '{"id":"ana"}', now())`);
    }

    expect((await run(client)).applied).toEqual([NAME]);

    const sql = `SELECT DISTINCT column_name AS name
                   FROM information_schema.columns
                  WHERE table_schema = 'public' AND is_nullable = 'NO'
                    AND table_name IN ('action_stops', 'legal_holds')
                  ORDER BY 1`;
    expect(await selectRows({ client, sql })).toEqual([
      { name: 'created_at' },
      { name: 'id' },
    ]);
    const kept = 'SELECT reason, created_by FROM legal_holds';
    expect(await selectRows({ client, sql: kept })).toEqual([
      { reason: 'why', created_by: { id: 'ana' } },
    ]);
  });

  test('re-running it is a no-op', async () => {
    expect((await run(client)).applied).toEqual([]);
  });
});
