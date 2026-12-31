import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_unit_key_${process.pid}`;
const BARE = `${DATABASE}_bare`;
const NAME = '2026-12-30-quota-unit-report-key';
const HELD_KEY = 'quota_unit_reports_project_id_unit_held_key_idx';
const WINDOW_KEY = 'quota_unit_reports_project_id_unit_key_created_at_idx';

const run = async (args: { client: Sequelize; dryRun?: boolean }) => {
  const runner = createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {},
  });
  const result = await runner.run({ names: [NAME], dryRun: args.dryRun });
  return result.applied;
};

afterAll(async () => {
  await dropDatabase(DATABASE);
  await dropDatabase(BARE);
});

describe(NAME, () => {
  let client: Sequelize;

  const indexes = async () => {
    const rows = await selectRows<{ name: string }>({
      client,
      sql: `SELECT indexname AS name FROM pg_indexes
             WHERE tablename = 'quota_unit_reports' ORDER BY indexname`,
    });
    return rows.map(({ name }) => {
      return name;
    });
  };

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE quota_unit_reports (
        id bigserial, project_id integer NOT NULL, unit varchar(64) NOT NULL,
        quantity integer NOT NULL, actor_public_id varchar(32),
        actor_group_public_id varchar(32),
        idempotency_key varchar(255) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        released_at timestamptz
      );
    `);
  });

  afterAll(async () => {
    await client?.close();
  });

  test('a dry run changes nothing', async () => {
    await run({ client, dryRun: true });
    expect(await indexes()).toEqual([]);
  });

  test('adds the column and its indexes, once', async () => {
    expect(await run({ client })).toEqual([NAME]);
    expect(await indexes()).toEqual([HELD_KEY, WINDOW_KEY]);
    expect(await run({ client })).toEqual([]);
  });

  test('takes what the previous release writes, which names no key', async () => {
    await client.query(
      `INSERT INTO quota_unit_reports (project_id, unit, quantity, idempotency_key)
       VALUES (1, 'wallet', 1, 'a')`
    );
    expect(
      await selectRows({ client, sql: 'SELECT key FROM quota_unit_reports' })
    ).toEqual([{ key: null }]);
  });

  test.each([
    ['held', 'released_at IS NULL', HELD_KEY],
    [
      'counted in a window',
      "created_at >= now() - interval '1 day'",
      WINDOW_KEY,
    ],
  ])(
    'the units %s of a key are read from its index',
    async (_name, counted, index) => {
      await client.query(`
      INSERT INTO quota_unit_reports
        (project_id, unit, quantity, key, idempotency_key, released_at, created_at)
      SELECT 1, 'wallet', 1, 'port-' || n % 500, 'wallet-' || n,
             CASE WHEN n % 2 = 0 THEN now() END, now() - n * interval '1 hour'
        FROM generate_series(1, 20000) AS n;
      ANALYZE quota_unit_reports;
    `);
      const plan = await selectRows<{ 'QUERY PLAN': string }>({
        client,
        sql: `EXPLAIN SELECT sum(quantity) FROM quota_unit_reports
             WHERE project_id = 1 AND unit = 'wallet' AND ${counted}
               AND actor_public_id IS NULL AND key = 'port-1'`,
      });
      expect(JSON.stringify(plan)).toContain(index);
    }
  );

  test('a database whose reports sync has not reached is left to sync', async () => {
    const bare = await createDatabase(BARE);
    try {
      expect(await run({ client: bare })).toEqual([]);
    } finally {
      await bare.close();
    }
  });
});
