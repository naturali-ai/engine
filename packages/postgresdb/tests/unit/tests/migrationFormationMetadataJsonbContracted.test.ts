import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import {
  columnType,
  createDatabase,
  dropDatabase,
  selectRows,
} from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_formation_metadata_jsonb_contracted_${process.pid}`;
const EXPAND = '2026-12-17-formation-metadata-jsonb';
const NAME = '2026-12-17-formation-metadata-jsonb-contracted';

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
      CREATE TABLE formations (
        id serial PRIMARY KEY,
        public_id varchar(32) NOT NULL,
        metadata json DEFAULT NULL
      );
      INSERT INTO formations (public_id, metadata)
        VALUES ('frm_stored', '{"tier":"gold"}');
    `);
    await runnerFor({ client }).run({ names: [EXPAND] });
    // A bag whose metadata_jsonb the trigger did not fill.
    await client.query(`
      ALTER TABLE formations DISABLE TRIGGER formations_metadata_keep_equal;
      INSERT INTO formations (public_id, metadata)
        VALUES ('frm_unmirrored', '{"tier":"silver"}');
      ALTER TABLE formations ENABLE TRIGGER formations_metadata_keep_equal;
    `);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('drops the json column', async () => {
    expect(
      await columnType({ client, table: 'formations', column: 'metadata' })
    ).toBeUndefined();
    expect(
      await columnType({
        client,
        table: 'formations',
        column: 'metadata_jsonb',
      })
    ).toBe('jsonb');
  });

  test('drops the trigger and its function', async () => {
    const triggers = await selectRows<{ count: string }>({
      client,
      sql: `SELECT count(*) FROM pg_trigger
             WHERE tgname = 'formations_metadata_keep_equal'`,
    });
    const functions = await selectRows<{ count: string }>({
      client,
      sql: `SELECT count(*) FROM pg_proc
             WHERE proname = 'formations_metadata_keep_equal'`,
    });
    expect(Number(triggers[0].count)).toBe(0);
    expect(Number(functions[0].count)).toBe(0);
  });

  test('every bag is in metadata_jsonb', async () => {
    const rows = await selectRows<{
      public_id: string;
      metadata_jsonb: unknown;
    }>({
      client,
      sql: `SELECT public_id, metadata_jsonb FROM formations
               ORDER BY public_id`,
    });
    expect(rows).toEqual([
      { public_id: 'frm_stored', metadata_jsonb: { tier: 'gold' } },
      { public_id: 'frm_unmirrored', metadata_jsonb: { tier: 'silver' } },
    ]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
