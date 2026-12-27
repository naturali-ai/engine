import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_queue_item_ids_${process.pid}`;
const NAME = '2026-12-27-queue-item-ids-bigint';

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
      CREATE TABLE eval_runs (id serial PRIMARY KEY);
      CREATE TABLE orchestration_run_tasks (
        id serial PRIMARY KEY, public_id varchar(32) NOT NULL,
        orchestration_run_id integer NOT NULL, kind varchar(16) NOT NULL,
        available_at timestamptz NOT NULL, claimed_at timestamptz,
        lease_expires_at timestamptz, attempts integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
      INSERT INTO orchestration_run_tasks
        (id, public_id, orchestration_run_id, kind, available_at, created_at, updated_at)
        VALUES (2147483646, 'orch_task_kept', 7, 'wake', now(), now(), now());
    `);
    // Together: the table is still to be created when each is asked whether it
    // is applied.
    await runnerFor({ client }).run({
      names: [
        '2026-12-22-queue-items',
        '2026-12-23-queue-items-contracted',
        NAME,
      ],
    });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('keeps the ids, and numbers past 32 bits', async () => {
    await client.query(`
      INSERT INTO queue_items
        (public_id, queue, payload, available_at, created_at, updated_at)
        SELECT 'item_' || n, 'q', '{}', now(), now(), now()
          FROM generate_series(1, 2) AS n`);

    expect(
      await selectRows({
        client,
        sql: 'SELECT id, public_id FROM queue_items ORDER BY id',
      })
    ).toEqual([
      { id: '2147483646', public_id: 'orch_task_kept' },
      { id: '2147483647', public_id: 'item_1' },
      { id: '2147483648', public_id: 'item_2' },
    ]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
