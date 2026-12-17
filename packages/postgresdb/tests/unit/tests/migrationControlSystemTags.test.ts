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

const DATABASE = `naturali_engine_migration_control_system_tags_${process.pid}`;
const NAME = '2026-12-17-control-system-tags';
const TABLES = ['formations', 'ingestion_rules', 'policies'];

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
    await client.query(
      TABLES.map((table) => {
        return `CREATE TABLE ${table} (
          id serial PRIMARY KEY,
          public_id varchar(32) NOT NULL
        );
        INSERT INTO ${table} (public_id) VALUES ('stored');`;
      }).join('\n')
    );
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  const systemTagsOf = async (args: { table: string; publicId: string }) => {
    const [row] = await selectRows<{ system_tags: unknown }>({
      client,
      sql: `SELECT system_tags FROM ${args.table}
             WHERE public_id = '${args.publicId}'`,
    });
    return row.system_tags;
  };

  test.each(TABLES)('adds %s.system_tags as jsonb', async (table) => {
    expect(await columnType({ client, table, column: 'system_tags' })).toBe(
      'jsonb'
    );
  });

  test.each(TABLES)('a stored %s row reads an empty bag', async (table) => {
    expect(await systemTagsOf({ table, publicId: 'stored' })).toEqual({});
  });

  test.each(TABLES)(
    'a %s row the previous release inserts reads an empty bag',
    async (table) => {
      await client.query(
        `INSERT INTO ${table} (public_id) VALUES ('previous')`
      );

      expect(await systemTagsOf({ table, publicId: 'previous' })).toEqual({});
    }
  );

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
