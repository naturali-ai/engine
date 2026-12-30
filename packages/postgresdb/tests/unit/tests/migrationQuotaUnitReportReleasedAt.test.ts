import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_unit_released_${process.pid}`;
const BARE = `${DATABASE}_bare`;
const NAME = '2026-12-30-quota-unit-report-released-at';
const EVERY_KEY = 'quota_unit_reports_project_id_idempotency_key_unique';
const HELD_KEY = 'quota_unit_reports_project_id_held_idempotency_key_unique';
const HELD_ACTOR =
  'quota_unit_reports_project_id_unit_held_actor_public_id_idx';
const HELD_GROUP = 'quota_unit_reports_project_id_unit_held_actor_group_id_idx';

const run = async (args: { client: Sequelize; dryRun?: boolean }) => {
  const lines: string[] = [];
  const runner = createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: (line) => {
      lines.push(line);
    },
  });
  const result = await runner.run({ names: [NAME], dryRun: args.dryRun });
  return { result, log: lines.join('\n') };
};

afterAll(async () => {
  await dropDatabase(DATABASE);
  await dropDatabase(BARE);
});

describe(NAME, () => {
  let client: Sequelize;

  const indexes = async () => {
    const rows = await selectRows<{ name: string; definition: string }>({
      client,
      sql: `SELECT indexname AS name, indexdef AS definition FROM pg_indexes
             WHERE tablename = 'quota_unit_reports' ORDER BY indexname`,
    });
    return Object.fromEntries(
      rows.map(({ name, definition }) => {
        return [name, definition];
      })
    );
  };

  /** What the previous release writes: it names no `released_at`. */
  const report = (key: string) => {
    return client.query(
      `INSERT INTO quota_unit_reports (project_id, unit, quantity, idempotency_key)
       VALUES (1, 'case', 1, '${key}')`
    );
  };

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE quota_unit_reports (
        id bigserial, project_id integer NOT NULL, unit varchar(64) NOT NULL,
        quantity integer NOT NULL, actor_public_id varchar(32),
        actor_group_public_id varchar(32),
        idempotency_key varchar(255) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX ${EVERY_KEY}
        ON quota_unit_reports (project_id, idempotency_key);
    `);
    await report('a');
  });

  afterAll(async () => {
    await client?.close();
  });

  test('a dry run changes nothing', async () => {
    const { log } = await run({ client, dryRun: true });
    expect(log).toContain('CREATE UNIQUE INDEX CONCURRENTLY');
    expect(log).toContain(`DROP INDEX CONCURRENTLY IF EXISTS "${EVERY_KEY}"`);
    expect(Object.keys(await indexes())).toEqual([EVERY_KEY]);
  });

  test('replaces the index over every key by the ones of what is held', async () => {
    expect((await run({ client })).result.applied).toEqual([NAME]);
    const held = await indexes();
    expect(Object.keys(held).sort()).toEqual(
      [HELD_KEY, HELD_ACTOR, HELD_GROUP].sort()
    );
    for (const definition of Object.values(held)) {
      expect(definition).toContain('WHERE (released_at IS NULL)');
    }
    expect((await run({ client })).result.applied).toEqual([]);
  });

  test('a released key is free, one held is not', async () => {
    await expect(report('a')).rejects.toMatchObject({
      name: 'SequelizeUniqueConstraintError',
    });
    await client.query(`UPDATE quota_unit_reports SET released_at = now()`);
    await report('a');
  });

  test.each([
    ['actor_public_id', HELD_ACTOR],
    ['actor_group_public_id', HELD_GROUP],
  ])('the count held by %s reads its index', async (column, index) => {
    await client.query(`
      INSERT INTO quota_unit_reports
        (project_id, unit, quantity, ${column}, idempotency_key, released_at)
      SELECT 1, 'case', 1, 'holder-' || n % 500, '${column}-' || n,
             CASE WHEN n % 2 = 0 THEN now() END
        FROM generate_series(1, 20000) AS n;
      ANALYZE quota_unit_reports;
    `);
    const plan = await selectRows<{ 'QUERY PLAN': string }>({
      client,
      sql: `EXPLAIN SELECT sum(quantity) FROM quota_unit_reports
             WHERE project_id = 1 AND unit = 'case' AND released_at IS NULL
               AND ${column} = 'holder-1'`,
    });
    expect(JSON.stringify(plan)).toContain(index);
  });

  test('a database whose reports sync has not reached is left to sync', async () => {
    const bare = await createDatabase(BARE);
    try {
      expect((await run({ client: bare })).result.applied).toEqual([]);
    } finally {
      await bare.close();
    }
  });
});
