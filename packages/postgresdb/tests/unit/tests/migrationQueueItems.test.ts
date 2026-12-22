import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_queue_items_${process.pid}`;
const NAME = '2026-12-22-queue-items';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

afterAll(async () => {
  await dropDatabase(DATABASE);
});

/** The previous release's statements, as its models and claims write them. */
describe(NAME, () => {
  let client: Sequelize;

  const rows = <T>(sql: string) => {
    return selectRows<T>({ client, sql });
  };

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE projects (id serial PRIMARY KEY);
      CREATE TABLE orchestration_runs (id serial PRIMARY KEY, project_id integer NOT NULL);
      CREATE TABLE eval_runs (id serial PRIMARY KEY);
      CREATE TABLE dataset_items (id serial PRIMARY KEY);
      CREATE TYPE enum_orchestration_run_tasks_kind AS ENUM ('continue', 'wake', 'resume');
      CREATE TABLE orchestration_run_tasks (
        id serial PRIMARY KEY, public_id varchar(32) NOT NULL,
        orchestration_run_id integer NOT NULL REFERENCES orchestration_runs (id),
        kind enum_orchestration_run_tasks_kind NOT NULL,
        available_at timestamptz NOT NULL, claimed_at timestamptz,
        lease_expires_at timestamptz, attempts integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
      CREATE UNIQUE INDEX orchestration_run_tasks_public_id_unique ON orchestration_run_tasks (public_id);
      CREATE TABLE eval_run_tasks (
        id serial PRIMARY KEY, public_id varchar(32) NOT NULL,
        eval_run_id integer NOT NULL REFERENCES eval_runs (id) ON DELETE CASCADE,
        dataset_item_id integer NOT NULL REFERENCES dataset_items (id) ON DELETE CASCADE,
        available_at timestamptz NOT NULL, claimed_at timestamptz,
        lease_expires_at timestamptz, attempts integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
      INSERT INTO projects DEFAULT VALUES;
      INSERT INTO orchestration_runs (project_id) VALUES (1), (1);
      INSERT INTO eval_runs DEFAULT VALUES;
      INSERT INTO dataset_items SELECT FROM generate_series(1, 3);
      INSERT INTO orchestration_run_tasks
        (public_id, orchestration_run_id, kind, available_at, claimed_at, lease_expires_at, attempts, created_at, updated_at)
        VALUES ('orch_task_a', 1, 'wake', now(), now(), now() + interval '1 minute', 1, now(), now()),
               ('orch_task_b', 2, 'continue', now() - interval '1 minute', NULL, NULL, 0, now(), now());
      INSERT INTO eval_run_tasks
        (public_id, eval_run_id, dataset_item_id, available_at, claimed_at, lease_expires_at, attempts, created_at, updated_at)
        VALUES ('evtsk_a', 1, 1, now(), now(), now() + interval '1 minute', 2, now(), now()),
               ('evtsk_b', 1, 2, '9999-12-31T00:00:00Z', NULL, NULL, 0, now(), now());
    `);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
  });

  test('every queued row moves, with its claim, to its queue', async () => {
    expect(
      await rows(`SELECT public_id, queue, group_key, dedupe_key, payload,
                         attempts, claimed_at IS NOT NULL AS claimed
                    FROM queue_items WHERE public_id ~ '_[ab]$'
                   ORDER BY public_id`)
    ).toEqual([
      {
        public_id: 'evtsk_a',
        queue: 'eval_items',
        group_key: '1',
        dedupe_key: '1:1',
        payload: { datasetItemId: 1 },
        attempts: 2,
        claimed: true,
      },
      {
        public_id: 'evtsk_b',
        queue: 'eval_items',
        group_key: '1',
        dedupe_key: '1:2',
        payload: { datasetItemId: 2 },
        attempts: 0,
        claimed: false,
      },
      {
        public_id: 'orch_task_a',
        queue: 'orchestration_runs',
        group_key: '1',
        dedupe_key: null,
        payload: { kind: 'wake' },
        attempts: 1,
        claimed: true,
      },
      {
        public_id: 'orch_task_b',
        queue: 'orchestration_runs',
        group_key: '2',
        dedupe_key: null,
        payload: { kind: 'continue' },
        attempts: 0,
        claimed: false,
      },
    ]);
  });

  test('a row held at the deploy is acknowledged by the id its worker read', async () => {
    const held = `SELECT id, public_id FROM`;
    expect(await rows(`${held} orchestration_run_tasks WHERE id = 1`)).toEqual([
      { id: 1, public_id: 'orch_task_a' },
    ]);
    expect(await rows(`${held} eval_run_tasks WHERE id = 1`)).toEqual([
      { id: 1, public_id: 'evtsk_a' },
    ]);

    await client.transaction(async (transaction) => {
      await client.query('DELETE FROM eval_run_tasks WHERE id = 1', {
        transaction,
      });
      const [left] = await client.query(
        `SELECT public_id FROM queue_items WHERE public_id ~ '_[ab]$' ORDER BY 1`,
        { transaction }
      );
      expect(left).toEqual([
        { public_id: 'evtsk_b' },
        { public_id: 'orch_task_a' },
        { public_id: 'orch_task_b' },
      ]);
      await client.query('DELETE FROM orchestration_run_tasks WHERE id = 1', {
        transaction,
      });
    });
  });

  test('the previous release enqueues through the views', async () => {
    const [run] = await rows<{ id: number; attempts: number }>(
      `INSERT INTO orchestration_run_tasks
         (id, public_id, orchestration_run_id, kind, available_at, attempts, created_at, updated_at)
         VALUES (DEFAULT, 'orch_task_c', 2, 'continue', now(), 0, now(), now())
         RETURNING id, attempts`
    );
    expect(run.attempts).toBe(0);
    expect(
      await rows(
        `SELECT group_key, payload FROM queue_items WHERE id = ${run.id}`
      )
    ).toEqual([{ group_key: '2', payload: { kind: 'continue' } }]);

    const enqueueItem = (publicId: string) => {
      return rows<{ id: number }>(
        `INSERT INTO eval_run_tasks
           (id, public_id, eval_run_id, dataset_item_id, available_at, attempts, created_at, updated_at)
           VALUES (DEFAULT, '${publicId}', 1, 3, now(), 0, now(), now())
           ON CONFLICT DO NOTHING RETURNING id`
      );
    };
    const [item] = await enqueueItem('evtsk_c');
    expect(await enqueueItem('evtsk_d')).toEqual([]);
    expect(
      await rows(
        `SELECT dataset_item_id FROM eval_run_tasks WHERE id = ${item.id}`
      )
    ).toEqual([{ dataset_item_id: 3 }]);
  });

  test('the previous release claims, skipping what another worker locked', async () => {
    const claim = `SELECT t.id, r.project_id
                     FROM orchestration_run_tasks t
                     JOIN orchestration_runs r ON r.id = t.orchestration_run_id
                    WHERE t.available_at <= now()
                      AND (t.claimed_at IS NULL OR t.lease_expires_at < now())
                      AND t.public_id = 'orch_task_b'
                    ORDER BY t.available_at LIMIT 5 FOR UPDATE OF t SKIP LOCKED`;
    await client.transaction(async (transaction) => {
      const [mine] = await client.query(claim, { transaction });
      expect(mine).toEqual([{ id: 2, project_id: 1 }]);
      expect(await rows(claim)).toEqual([]);
      await client.query(
        `UPDATE orchestration_run_tasks
            SET claimed_at = now(), lease_expires_at = now() + interval '1 minute',
                attempts = "attempts" + 1
          WHERE id IN (2)`,
        { transaction }
      );
    });
    expect(
      await rows(`SELECT attempts, claimed_at IS NOT NULL AS claimed
                    FROM queue_items WHERE id = 2`)
    ).toEqual([{ attempts: 1, claimed: true }]);
  });

  test('running it again changes nothing', async () => {
    const before = await rows('SELECT id FROM queue_items ORDER BY id');
    await runnerFor({ client }).run({ names: [NAME] });
    expect(await rows('SELECT id FROM queue_items ORDER BY id')).toEqual(
      before
    );
  });
});
