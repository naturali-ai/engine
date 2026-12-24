import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_playbook_lease_${process.pid}`;
const NAME = '2026-12-24-playbook-lease-dropped';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

const leaseColumns = async (args: { client: Sequelize }) => {
  return selectRows<{ table: string }>({
    client: args.client,
    sql: `SELECT table_name AS table FROM information_schema.columns
           WHERE table_schema = current_schema()
             AND column_name = 'lease_expires_at'
           ORDER BY table_name`,
  });
};

describe(NAME, () => {
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE playbook_executions (
        id serial PRIMARY KEY, status varchar(255) NOT NULL,
        lease_expires_at timestamptz);
      CREATE TABLE playbook_exports (
        id serial PRIMARY KEY, status varchar(255) NOT NULL,
        lease_expires_at timestamptz);
      INSERT INTO playbook_executions (status, lease_expires_at)
        VALUES ('running', '2026-12-24T10:00:00Z');
      INSERT INTO playbook_exports (status) VALUES ('completed');
    `);
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('drops the lease column of both tables and keeps their rows', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([NAME]);
    expect(await leaseColumns({ client })).toEqual([]);
    expect(
      await selectRows({
        client,
        sql: `SELECT status FROM playbook_executions
              UNION ALL SELECT status FROM playbook_exports`,
      })
    ).toEqual([{ status: 'running' }, { status: 'completed' }]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
