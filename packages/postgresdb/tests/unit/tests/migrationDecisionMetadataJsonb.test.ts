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

const DATABASE = `naturali_engine_migration_decision_metadata_jsonb_${process.pid}`;
const NAME = '2026-12-14-decision-metadata-jsonb';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

const publicIds = (rows: Array<{ public_id: string }>) => {
  return rows.map((row) => {
    return row.public_id;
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

      INSERT INTO decisions (public_id, metadata) VALUES
        ('dec_object', '{"tier":"gold","score":3}'),
        ('dec_json_null', 'null'),
        ('dec_absent', NULL);
    `);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  const metadataOf = async (publicId: string) => {
    const [row] = await selectRows<{ metadata: unknown }>({
      client,
      sql: `SELECT metadata FROM decisions WHERE public_id = '${publicId}'`,
    });
    return row.metadata;
  };

  test('the column becomes jsonb', async () => {
    expect(
      await columnType({ client, table: 'decisions', column: 'metadata' })
    ).toBe('jsonb');
  });

  test('every stored bag reads back the value it held', async () => {
    expect(await metadataOf('dec_object')).toEqual({ tier: 'gold', score: 3 });
    expect(await metadataOf('dec_json_null')).toBeNull();
    expect(await metadataOf('dec_absent')).toBeNull();
  });

  test('the column answers containment without a cast', async () => {
    const rows = await selectRows<{ public_id: string }>({
      client,
      sql: `SELECT public_id FROM decisions WHERE metadata @> '{"tier":"gold"}'`,
    });

    expect(publicIds(rows)).toEqual(['dec_object']);
  });

  /**
   * The previous release writes the bag as JSON text and filters it through a
   * `::jsonb` cast; both keep working on the converted column.
   */
  test('the previous release still writes and filters the column', async () => {
    await client.query(
      `INSERT INTO decisions (public_id, metadata)
         VALUES ('dec_previous', '{"tier":"silver"}')`
    );
    const rows = await selectRows<{ public_id: string }>({
      client,
      sql: `SELECT public_id FROM decisions
             WHERE (metadata)::jsonb @> '{"tier":"silver"}'::jsonb`,
    });

    expect(publicIds(rows)).toEqual(['dec_previous']);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
