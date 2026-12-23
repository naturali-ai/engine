import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_queue_items_contracted_${process.pid}`;
const EXPAND = '2026-12-22-queue-items';
const NAME = '2026-12-23-queue-items-contracted';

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
      CREATE TYPE enum_orchestration_run_tasks_kind AS ENUM ('continue', 'wake', 'resume');
      CREATE TABLE orchestration_run_tasks (
        id serial PRIMARY KEY, public_id varchar(32) NOT NULL,
        orchestration_run_id integer NOT NULL,
        kind enum_orchestration_run_tasks_kind NOT NULL,
        available_at timestamptz NOT NULL, claimed_at timestamptz,
        lease_expires_at timestamptz, attempts integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
      CREATE TABLE eval_run_tasks (
        id serial PRIMARY KEY, public_id varchar(32) NOT NULL,
        eval_run_id integer NOT NULL, dataset_item_id integer NOT NULL,
        available_at timestamptz NOT NULL, claimed_at timestamptz,
        lease_expires_at timestamptz, attempts integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
      INSERT INTO eval_runs DEFAULT VALUES;
      INSERT INTO orchestration_run_tasks
        (public_id, orchestration_run_id, kind, available_at, created_at, updated_at)
        VALUES ('orch_task_live', 7, 'wake', now(), now(), now());
      INSERT INTO eval_run_tasks
        (public_id, eval_run_id, dataset_item_id, available_at, created_at, updated_at)
        VALUES ('evtsk_live', 1, 1, now(), now(), now()),
               ('evtsk_orphan', 2, 1, '9999-12-31T00:00:00Z', now(), now());
    `);
    await runnerFor({ client }).run({ names: [EXPAND] });
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('drops the views, their functions and the enum type', async () => {
    expect(
      await selectRows({
        client,
        sql: `SELECT relname AS name FROM pg_class
               WHERE relname IN ('orchestration_run_tasks', 'eval_run_tasks')
              UNION ALL
              SELECT proname FROM pg_proc
               WHERE proname IN ('orchestration_run_tasks_insert', 'eval_run_tasks_insert')
              UNION ALL
              SELECT typname FROM pg_type
               WHERE typname = 'enum_orchestration_run_tasks_kind'`,
      })
    ).toEqual([]);
  });

  test('keeps every live item, and deletes those of an eval run that is gone', async () => {
    expect(
      await selectRows({
        client,
        sql: `SELECT public_id, queue, group_key, payload FROM queue_items
               ORDER BY public_id`,
      })
    ).toEqual([
      {
        public_id: 'evtsk_live',
        queue: 'eval_items',
        group_key: '1',
        payload: { datasetItemId: 1 },
      },
      {
        public_id: 'orch_task_live',
        queue: 'orchestration_runs',
        group_key: '7',
        payload: { kind: 'wake' },
      },
    ]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
