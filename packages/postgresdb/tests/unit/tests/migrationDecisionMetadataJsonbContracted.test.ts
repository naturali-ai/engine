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

const DATABASE = `naturali_engine_migration_decision_metadata_jsonb_contracted_${process.pid}`;
const EXPAND = '2026-12-14-decision-metadata-jsonb';
const NAME = '2026-12-15-decision-metadata-jsonb-contracted';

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
      CREATE TABLE decisions (
        id serial PRIMARY KEY,
        public_id varchar(32) NOT NULL,
        metadata json DEFAULT NULL
      );
      INSERT INTO decisions (public_id, metadata)
        VALUES ('dec_stored', '{"tier":"gold"}');
    `);
    await runnerFor({ client }).run({ names: [EXPAND] });
    // A bag whose metadata_jsonb the trigger did not fill.
    await client.query(`
      ALTER TABLE decisions DISABLE TRIGGER decisions_metadata_keep_equal;
      INSERT INTO decisions (public_id, metadata)
        VALUES ('dec_unmirrored', '{"tier":"silver"}');
      ALTER TABLE decisions ENABLE TRIGGER decisions_metadata_keep_equal;
    `);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('drops the json column', async () => {
    expect(
      await columnType({ client, table: 'decisions', column: 'metadata' })
    ).toBeUndefined();
    expect(
      await columnType({ client, table: 'decisions', column: 'metadata_jsonb' })
    ).toBe('jsonb');
  });

  test('drops the trigger and its function', async () => {
    const triggers = await selectRows<{ count: string }>({
      client,
      sql: `SELECT count(*) FROM pg_trigger
             WHERE tgname = 'decisions_metadata_keep_equal'`,
    });
    const functions = await selectRows<{ count: string }>({
      client,
      sql: `SELECT count(*) FROM pg_proc
             WHERE proname = 'decisions_metadata_keep_equal'`,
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
      sql: `SELECT public_id, metadata_jsonb FROM decisions
               ORDER BY public_id`,
    });
    expect(rows).toEqual([
      { public_id: 'dec_stored', metadata_jsonb: { tier: 'gold' } },
      { public_id: 'dec_unmirrored', metadata_jsonb: { tier: 'silver' } },
    ]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
