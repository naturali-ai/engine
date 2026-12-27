import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_record_settles_contracted_${process.pid}`;
const NAME = '2026-12-27-supervision-record-settles-contracted';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

describe(NAME, () => {
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE supervision_records (
        generation integer PRIMARY KEY, settles boolean,
        action_until timestamptz);
      INSERT INTO supervision_records VALUES
        (1, true, now()), (2, NULL, NULL);
    `);
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('drops the columns and keeps the records', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([NAME]);
    const sql = 'SELECT * FROM supervision_records ORDER BY generation';
    expect(await selectRows({ client, sql })).toEqual([
      { generation: 1 },
      { generation: 2 },
    ]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
