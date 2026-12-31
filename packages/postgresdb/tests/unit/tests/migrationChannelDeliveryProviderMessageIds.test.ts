import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_delivery_message_ids_${process.pid}`;
const BARE = `${DATABASE}_bare`;
const NAME = '2026-12-31-channel-delivery-provider-message-ids';
const INDEX = 'channel_deliveries_provider_message_ids_gin_idx';

const runnerFor = (args: { client: Sequelize; log?: string[] }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: (message: string) => {
      args.log?.push(message);
    },
  });
};

const indexOf = async (client: Sequelize) => {
  const [row] = await selectRows<{ definition: string; valid: boolean }>({
    client,
    sql: `SELECT pg_get_indexdef(i.indexrelid) AS definition,
                 i.indisvalid AS valid
            FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
           WHERE c.relname = '${INDEX}'`,
  });
  return row;
};

afterAll(async () => {
  await dropDatabase(DATABASE);
  await dropDatabase(BARE);
});

describe(NAME, () => {
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE channel_deliveries (id serial PRIMARY KEY);
      INSERT INTO channel_deliveries DEFAULT VALUES;
    `);
  });

  afterAll(async () => {
    await client?.close();
  });

  test('builds the index concurrently, so writes go on during the build', async () => {
    const log: string[] = [];

    await runnerFor({ client, log }).run({ names: [NAME], dryRun: true });

    expect(log.join('\n')).toContain(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX} ON channel_deliveries`
    );
  });

  test('adds the column, empty on every row, and the index the model declares', async () => {
    await runnerFor({ client }).run({ names: [NAME] });

    expect(await indexOf(client)).toEqual({
      definition: `CREATE INDEX ${INDEX} ON public.channel_deliveries USING gin (provider_message_ids)`,
      valid: true,
    });
    expect(
      await selectRows({
        client,
        sql: 'SELECT provider_message_ids AS ids FROM channel_deliveries',
      })
    ).toEqual([{ ids: [] }]);
  });

  test('rebuilds one a failed build left invalid', async () => {
    await client.query(
      `UPDATE pg_index SET indisvalid = false
        WHERE indexrelid = '${INDEX}'::regclass`
    );
    await client.query(`DELETE FROM schema_migrations WHERE name = '${NAME}'`);

    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([NAME]);
    expect((await indexOf(client)).valid).toBe(true);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });

  test('a database without channel_deliveries is left to sync', async () => {
    const bare = await createDatabase(BARE);
    try {
      await runnerFor({ client: bare }).run({ names: [NAME] });

      expect(await indexOf(bare)).toBeUndefined();
    } finally {
      await bare.close();
    }
  });
});
