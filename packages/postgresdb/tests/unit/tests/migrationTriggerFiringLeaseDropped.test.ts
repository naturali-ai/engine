import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_trigger_firing_lease_${process.pid}`;
const NAME = '2026-12-25-trigger-firing-lease-dropped';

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
      CREATE TABLE trigger_firings (
        id serial PRIMARY KEY, status varchar(255) NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        lease_expires_at timestamptz);
      CREATE INDEX trigger_firings_status_lease_expires_at_idx
        ON trigger_firings (status, lease_expires_at);
      INSERT INTO trigger_firings (status, attempts, lease_expires_at)
        VALUES ('running', 2, '2026-12-25T10:00:00Z'), ('succeeded', 1, NULL);
    `);
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('drops the lease, the attempt count and their index, keeping the rows', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([NAME]);
    expect(
      await selectRows({
        client,
        sql: `SELECT column_name AS name FROM information_schema.columns
               WHERE table_name = 'trigger_firings'
                 AND column_name IN ('lease_expires_at', 'attempts')
              UNION ALL
              SELECT indexname FROM pg_indexes
               WHERE indexname = 'trigger_firings_status_lease_expires_at_idx'`,
      })
    ).toEqual([]);
    expect(
      await selectRows({
        client,
        sql: `SELECT status FROM trigger_firings ORDER BY id`,
      })
    ).toEqual([{ status: 'running' }, { status: 'succeeded' }]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
