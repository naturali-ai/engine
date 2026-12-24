import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_webhook_delivery_lease_${process.pid}`;
const NAME = '2026-12-24-webhook-delivery-lease-dropped';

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
      CREATE TABLE webhook_deliveries (
        id serial PRIMARY KEY, webhook_id integer NOT NULL,
        status varchar(255) NOT NULL, next_attempt_at timestamptz,
        lease_expires_at timestamptz);
      CREATE INDEX webhook_deliveries_status_next_attempt_at_idx
        ON webhook_deliveries (status, next_attempt_at);
      CREATE TABLE queue_items (
        id serial PRIMARY KEY, public_id varchar(32) NOT NULL,
        queue varchar(64) NOT NULL, thread varchar(255),
        group_key varchar(255), dedupe_key varchar(255),
        payload json NOT NULL, available_at timestamptz NOT NULL,
        claimed_at timestamptz, lease_expires_at timestamptz,
        attempts integer NOT NULL DEFAULT 0,
        failures integer NOT NULL DEFAULT 0, failed_at timestamptz,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
      INSERT INTO webhook_deliveries (id, webhook_id, status, next_attempt_at)
        VALUES (1, 7, 'queued', '2026-12-24T10:00:00Z'),
               (2, 7, 'queued', NULL),
               (3, 8, 'queued', '2026-12-24T11:00:00Z'),
               (4, 8, 'completed', NULL);
      INSERT INTO queue_items
        (public_id, queue, thread, group_key, dedupe_key, payload,
         available_at, created_at, updated_at)
        VALUES ('qitem_held', 'webhook_deliveries', '3', '8', '3',
                '{"delivery_id":3}', '2026-12-24T11:00:00Z', now(), now());
    `);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('queues each pending delivery that holds no item, once', async () => {
    expect(
      await selectRows({
        client,
        sql: `SELECT thread, group_key, dedupe_key, payload,
                     available_at IS NOT NULL AS due,
                     public_id ~ '^qitem_[0-9a-f]{16}$' AS minted
                FROM queue_items WHERE queue = 'webhook_deliveries'
               ORDER BY dedupe_key`,
      })
    ).toEqual([
      {
        thread: '1',
        group_key: '7',
        dedupe_key: '1',
        payload: { delivery_id: 1 },
        due: true,
        minted: true,
      },
      {
        thread: '2',
        group_key: '7',
        dedupe_key: '2',
        payload: { delivery_id: 2 },
        due: true,
        minted: true,
      },
      {
        thread: '3',
        group_key: '8',
        dedupe_key: '3',
        payload: { delivery_id: 3 },
        due: true,
        minted: false,
      },
    ]);
    expect(
      await selectRows({
        client,
        sql: `SELECT available_at FROM queue_items WHERE dedupe_key = '1'`,
      })
    ).toEqual([{ available_at: new Date('2026-12-24T10:00:00Z') }]);
  });

  test('drops the lease column and the sweep index', async () => {
    expect(
      await selectRows({
        client,
        sql: `SELECT column_name AS name FROM information_schema.columns
               WHERE table_name = 'webhook_deliveries'
                 AND column_name = 'lease_expires_at'
              UNION ALL
              SELECT indexname FROM pg_indexes
               WHERE indexname = 'webhook_deliveries_status_next_attempt_at_idx'`,
      })
    ).toEqual([]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
