import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_run_sweep_indexes_${process.pid}`;
const BARE = `${DATABASE}_bare`;
const NAME = '2027-01-02-orchestration-run-sweep-indexes';
const WAKE = 'orchestration_runs_wake_at_idx';
const LEASE = 'orchestration_runs_lease_expires_at_idx';

const runnerFor = (args: { client: Sequelize; log?: string[] }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: (message: string) => {
      args.log?.push(message);
    },
  });
};

const indexesOf = async (client: Sequelize) => {
  return selectRows<{ name: string; definition: string; valid: boolean }>({
    client,
    sql: `SELECT c.relname AS name,
                 pg_get_indexdef(i.indexrelid) AS definition,
                 i.indisvalid AS valid
            FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
           WHERE c.relname IN ('${WAKE}', '${LEASE}')
           ORDER BY c.relname`,
  });
};

afterAll(async () => {
  await dropDatabase(DATABASE);
  await dropDatabase(BARE);
});

describe(NAME, () => {
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    // The shape the previous release stores, runs already waiting included.
    await client.query(`
      CREATE TYPE enum_orchestration_runs_status AS ENUM ('queued', 'running',
        'sleeping', 'awaiting_input', 'completed', 'failed', 'cancelled',
        'expired');
      CREATE TABLE orchestration_runs (
        id serial PRIMARY KEY,
        status enum_orchestration_runs_status NOT NULL DEFAULT 'running',
        wake_at timestamptz,
        lease_expires_at timestamptz
      );

      INSERT INTO orchestration_runs (status, wake_at, lease_expires_at) VALUES
        ('sleeping', now(), null),
        ('running', null, now()),
        ('completed', now(), now());
    `);
  });

  afterAll(async () => {
    await client?.close();
  });

  test('builds them concurrently, so writes go on during the build', async () => {
    const log: string[] = [];

    await runnerFor({ client, log }).run({ names: [NAME], dryRun: true });

    for (const index of [WAKE, LEASE]) {
      expect(log.join('\n')).toContain(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index} ON orchestration_runs`
      );
    }
  });

  test('builds the partial indexes the model declares', async () => {
    await runnerFor({ client }).run({ names: [NAME] });

    expect(await indexesOf(client)).toEqual([
      {
        name: LEASE,
        definition: `CREATE INDEX ${LEASE} ON public.orchestration_runs USING btree (lease_expires_at) WHERE (status = 'running'::enum_orchestration_runs_status)`,
        valid: true,
      },
      {
        name: WAKE,
        definition: `CREATE INDEX ${WAKE} ON public.orchestration_runs USING btree (wake_at) WHERE (status = 'sleeping'::enum_orchestration_runs_status)`,
        valid: true,
      },
    ]);
  });

  test('rebuilds one a failed build left invalid', async () => {
    await client.query(
      `UPDATE pg_index SET indisvalid = false
        WHERE indexrelid = '${WAKE}'::regclass`
    );
    await client.query(`DELETE FROM schema_migrations WHERE name = '${NAME}'`);

    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([NAME]);
    expect(
      (await indexesOf(client)).every((index) => {
        return index.valid;
      })
    ).toBe(true);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });

  test('a database without orchestration runs is left to sync', async () => {
    const bare = await createDatabase(BARE);
    try {
      await runnerFor({ client: bare }).run({ names: [NAME] });

      expect(await indexesOf(bare)).toEqual([]);
    } finally {
      await bare.close();
    }
  });
});
