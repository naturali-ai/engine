import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_record_settles_${process.pid}`;
const NAME = '2026-12-27-supervision-record-settles-nullable';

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
        generation integer PRIMARY KEY, settles boolean NOT NULL);
      INSERT INTO supervision_records VALUES (1, true);
    `);
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('takes a record with it and one without', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });
    expect(result.applied).toEqual([NAME]);

    await client.query(`
      INSERT INTO supervision_records VALUES (2, false);
      INSERT INTO supervision_records (generation) VALUES (3);
    `);
    const sql = 'SELECT settles FROM supervision_records ORDER BY generation';
    expect(await selectRows({ client, sql })).toEqual([
      { settles: true },
      { settles: false },
      { settles: null },
    ]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
