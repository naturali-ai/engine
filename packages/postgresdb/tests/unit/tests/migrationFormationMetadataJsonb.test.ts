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

const DATABASE = `naturali_engine_migration_formation_metadata_jsonb_${process.pid}`;
const NAME = '2026-12-17-formation-metadata-jsonb';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

type Row = { metadata: unknown; metadata_jsonb: unknown };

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

      INSERT INTO formations (public_id, metadata) VALUES
        ('form_object', '{"tier":"gold","score":3}'),
        ('form_absent', NULL);
    `);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  const rowOf = async (publicId: string): Promise<Row> => {
    const [row] = await selectRows<Row>({
      client,
      sql: `SELECT metadata, metadata_jsonb FROM formations
             WHERE public_id = '${publicId}'`,
    });
    return row;
  };

  test('adds metadata_jsonb beside the json column', async () => {
    expect(
      await columnType({
        client,
        table: 'formations',
        column: 'metadata_jsonb',
      })
    ).toBe('jsonb');
    expect(
      await columnType({ client, table: 'formations', column: 'metadata' })
    ).toBe('json');
  });

  test('backfills every stored bag', async () => {
    expect(await rowOf('form_object')).toEqual({
      metadata: { tier: 'gold', score: 3 },
      metadata_jsonb: { tier: 'gold', score: 3 },
    });
    expect(await rowOf('form_absent')).toEqual({
      metadata: null,
      metadata_jsonb: null,
    });
  });

  test('a bag the previous release writes reaches metadata_jsonb', async () => {
    await client.query(
      `INSERT INTO formations (public_id, metadata)
         VALUES ('form_previous', '{"tier":"silver"}')`
    );
    expect((await rowOf('form_previous')).metadata_jsonb).toEqual({
      tier: 'silver',
    });

    await client.query(
      `UPDATE formations SET metadata = '{"tier":"bronze"}'
        WHERE public_id = 'form_previous'`
    );
    expect((await rowOf('form_previous')).metadata_jsonb).toEqual({
      tier: 'bronze',
    });
  });

  test('a bag this release writes reaches the json column', async () => {
    await client.query(
      `INSERT INTO formations (public_id, metadata_jsonb)
         VALUES ('form_current', '{"tier":"silver"}')`
    );
    expect((await rowOf('form_current')).metadata).toEqual({ tier: 'silver' });

    await client.query(
      `UPDATE formations SET metadata_jsonb = NULL
        WHERE public_id = 'form_current'`
    );
    expect((await rowOf('form_current')).metadata).toBeNull();
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
