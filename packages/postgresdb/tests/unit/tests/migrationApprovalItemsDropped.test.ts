import type { RunResult, Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_approval_items_dropped_${process.pid}`;
const ABSENT_DATABASE = `naturali_engine_migration_approval_items_absent_${process.pid}`;
const NAME = '2026-12-14-approval-items-dropped';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

const relations = (args: { client: Sequelize }) => {
  return selectRows({
    client: args.client,
    sql: `SELECT relname AS name FROM pg_class
           WHERE relname LIKE 'approval_items%'
          UNION ALL
          SELECT typname AS name FROM pg_type
           WHERE typname LIKE 'enum_approval_items%'
          ORDER BY name`,
  });
};

afterAll(async () => {
  await dropDatabase(DATABASE);
  await dropDatabase(ABSENT_DATABASE);
});

describe(NAME, () => {
  let client: Sequelize;
  let firstRun: RunResult;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TYPE enum_approval_items_origin AS ENUM
        ('node', 'tool_call', 'task_transition');
      CREATE TYPE enum_approval_items_status AS ENUM
        ('pending', 'approved', 'rejected', 'expired');
      CREATE TABLE approval_items (
        id serial PRIMARY KEY, public_id varchar(32),
        origin enum_approval_items_origin, status enum_approval_items_status);
      CREATE UNIQUE INDEX approval_items_public_id_unique
        ON approval_items (public_id);
    `);
    firstRun = await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
  });

  test('drops the table, its index, its sequence and both enum types', async () => {
    expect(firstRun.applied).toEqual([NAME]);
    expect(await relations({ client })).toEqual([]);
  });

  test('a second run is a no-op', async () => {
    const second = await runnerFor({ client }).run({ names: [NAME] });
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([NAME]);
    expect(await relations({ client })).toEqual([]);
  });

  test('a database without the table records it without running', async () => {
    const absent = await createDatabase(ABSENT_DATABASE);
    try {
      const run = await runnerFor({ client: absent }).run({ names: [NAME] });
      expect(run.detected).toEqual([NAME]);
      expect(run.applied).toEqual([]);
    } finally {
      await absent.close();
    }
  });
});
