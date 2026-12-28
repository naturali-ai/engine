import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_reply_pending_index_${process.pid}`;
const BARE = `${DATABASE}_bare`;
const NAME = '2026-12-28-generation-reply-pending-index';
const INDEX = 'generations_reply_pending_completed_at_idx';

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
      CREATE TABLE generations (
        id serial PRIMARY KEY,
        status varchar(255) NOT NULL DEFAULT 'running',
        completed_at timestamptz,
        reply_pending boolean NOT NULL DEFAULT false
      );

      INSERT INTO generations (status, completed_at, reply_pending) VALUES
        ('completed', now(), true),
        ('completed', now(), false),
        ('failed', now(), true);
    `);
  });

  afterAll(async () => {
    await client?.close();
  });

  test('builds it concurrently, so writes go on during the build', async () => {
    const log: string[] = [];

    await runnerFor({ client, log }).run({ names: [NAME], dryRun: true });

    expect(log.join('\n')).toContain(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX} ON generations`
    );
  });

  test('builds the partial index the model declares', async () => {
    await runnerFor({ client }).run({ names: [NAME] });

    expect(await indexOf(client)).toEqual({
      definition: `CREATE INDEX ${INDEX} ON public.generations USING btree (completed_at) WHERE (((status)::text = 'completed'::text) AND (reply_pending = true))`,
      valid: true,
    });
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

  test('a database whose generations sync has not reached is left to sync', async () => {
    const bare = await createDatabase(BARE);
    try {
      await runnerFor({ client: bare }).run({ names: [NAME] });

      expect(await indexOf(bare)).toBeUndefined();
    } finally {
      await bare.close();
    }
  });
});
