import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_run_actor_index_${process.pid}`;
const BARE = `${DATABASE}_bare`;
const NAME = '2026-12-29-orchestration-run-actor-index';
const INDEX = 'orchestration_runs_actor_id_idx';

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
      CREATE TABLE actors (id serial PRIMARY KEY);
      CREATE TABLE orchestration_runs (id serial PRIMARY KEY);
      INSERT INTO orchestration_runs DEFAULT VALUES;
      INSERT INTO orchestration_runs DEFAULT VALUES;
    `);
  });

  afterAll(async () => {
    await client?.close();
  });

  test('builds it concurrently, so writes go on during the build', async () => {
    const log: string[] = [];

    await runnerFor({ client, log }).run({ names: [NAME], dryRun: true });

    expect(log.join('\n')).toContain(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX} ON orchestration_runs`
    );
  });

  test('adds the column with the key and the index the model declares', async () => {
    await runnerFor({ client }).run({ names: [NAME] });

    expect(await indexOf(client)).toEqual({
      definition: `CREATE INDEX ${INDEX} ON public.orchestration_runs USING btree (actor_id)`,
      valid: true,
    });
    expect(
      await selectRows({
        client,
        sql: `SELECT pg_get_constraintdef(oid) AS definition,
                     convalidated AS validated
                FROM pg_constraint
               WHERE conname = 'orchestration_runs_actor_id_fkey'`,
      })
    ).toEqual([
      {
        definition:
          'FOREIGN KEY (actor_id) REFERENCES actors(id) ON UPDATE CASCADE ON DELETE SET NULL',
        validated: true,
      },
    ]);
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

  test('a database without orchestration_runs is left to sync', async () => {
    const bare = await createDatabase(BARE);
    try {
      await runnerFor({ client: bare }).run({ names: [NAME] });

      expect(await indexOf(bare)).toBeUndefined();
    } finally {
      await bare.close();
    }
  });
});
