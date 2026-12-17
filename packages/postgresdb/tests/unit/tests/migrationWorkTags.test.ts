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

const DATABASE = `naturali_engine_migration_work_tags_${process.pid}`;
const NAME = '2026-12-17-work-tags';
const TABLES = ['workflows', 'tasks'];
const COLUMNS = ['tags', 'system_tags'];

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

  const CASES = TABLES.flatMap((table) => {
    return COLUMNS.map((column) => {
      return [table, column] as const;
    });
  });

  const bagOf = async (args: {
    table: string;
    column: string;
    publicId: string;
  }) => {
    const [row] = await selectRows<Record<string, unknown>>({
      client,
      sql: `SELECT ${args.column} FROM ${args.table}
             WHERE public_id = '${args.publicId}'`,
    });
    return row[args.column];
  };

  test.each(CASES)('adds %s.%s as jsonb', async (table, column) => {
    expect(await columnType({ client, table, column })).toBe('jsonb');
  });

  test.each(CASES)(
    'indexes %s.%s USING gin with jsonb_path_ops',
    async (table, column) => {
      const rows = await selectRows<{ indexdef: string }>({
        client,
        sql: `SELECT indexdef FROM pg_indexes
               WHERE schemaname = current_schema()
                 AND indexname = '${table}_${column}_gin_idx'`,
      });

      expect(
        rows.map((row) => {
          return row.indexdef;
        })
      ).toEqual([
        expect.stringContaining(`USING gin (${column} jsonb_path_ops)`),
      ]);
    }
  );

  test.each(CASES)(
    'a stored %s row reads an empty %s bag',
    async (table, column) => {
      expect(await bagOf({ table, column, publicId: 'stored' })).toEqual({});
    }
  );

  test.each(TABLES)(
    'a %s row the previous release inserts reads empty bags',
    async (table) => {
      await client.query(
        `INSERT INTO ${table} (public_id) VALUES ('previous')`
      );

      for (const column of COLUMNS) {
        expect(await bagOf({ table, column, publicId: 'previous' })).toEqual(
          {}
        );
      }
    }
  );

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
