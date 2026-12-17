import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_system_tags_contracted_${process.pid}`;
const EXPAND = '2026-12-17-system-tags';
const NAME = '2026-12-17-system-tags-contracted';

const TAGGED_TABLES = [
  'actors',
  'collection_items',
  'conversations',
  'documents',
  'files',
  'memories',
  'memory_stores',
  'sessions',
];

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

type Bags = { tags: unknown; system_tags: unknown };

describe(NAME, () => {
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(
      TAGGED_TABLES.map((table) => {
        return `CREATE TABLE ${table} (
          id serial PRIMARY KEY,
          public_id varchar(32) NOT NULL,
          tags jsonb DEFAULT '{}'
        );`;
      }).join('\n')
    );
    await runnerFor({ client }).run({ names: [EXPAND] });
    // Rows the trigger did not move.
    await client.query(`
      ALTER TABLE documents DISABLE TRIGGER documents_system_tags_from_previous_release;
      INSERT INTO documents (public_id, tags) VALUES
        ('doc_unmoved', '{"system.conversation":"conv_1","topic":"billing"}'),
        ('doc_untagged', NULL);
      ALTER TABLE documents ENABLE TRIGGER documents_system_tags_from_previous_release;
      INSERT INTO documents (public_id, tags, system_tags) VALUES
        ('doc_current', '{"system.team":"mine"}', '{"actor":"actor_1"}');
    `);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  const bagsOf = async (publicId: string): Promise<Bags> => {
    const [row] = await selectRows<Bags>({
      client,
      sql: `SELECT tags, system_tags FROM documents
             WHERE public_id = '${publicId}'`,
    });
    return row;
  };

  test('drops every trigger and their function', async () => {
    const triggers = await selectRows<{ count: string }>({
      client,
      sql: `SELECT count(*) FROM pg_trigger
             WHERE tgname LIKE '%_system_tags_from_previous_release'`,
    });
    const functions = await selectRows<{ count: string }>({
      client,
      sql: `SELECT count(*) FROM pg_proc
             WHERE proname = 'system_tags_from_previous_release'`,
    });
    expect(Number(triggers[0].count)).toBe(0);
    expect(Number(functions[0].count)).toBe(0);
  });

  test('moves the system.* keys of a row with no system_tags', async () => {
    expect(await bagsOf('doc_unmoved')).toEqual({
      tags: { topic: 'billing' },
      system_tags: { conversation: 'conv_1' },
    });
    expect(await bagsOf('doc_untagged')).toEqual({
      tags: null,
      system_tags: {},
    });
  });

  test('a row with system_tags keeps a system.* tag the tenant wrote', async () => {
    expect(await bagsOf('doc_current')).toEqual({
      tags: { 'system.team': 'mine' },
      system_tags: { actor: 'actor_1' },
    });
  });

  test('system_tags is NOT NULL with an empty default on every tagged table', async () => {
    const columns = await selectRows<{
      table_name: string;
      is_nullable: string;
      column_default: string;
    }>({
      client,
      sql: `SELECT table_name, is_nullable, column_default
              FROM information_schema.columns
             WHERE table_schema = 'public' AND column_name = 'system_tags'
             ORDER BY table_name`,
    });
    expect(columns).toEqual(
      TAGGED_TABLES.map((table) => {
        return {
          table_name: table,
          is_nullable: 'NO',
          column_default: "'{}'::jsonb",
        };
      })
    );
  });

  test('an insert naming no system_tags keeps its tags and gets an empty bag', async () => {
    await client.query(`
      INSERT INTO documents (public_id, tags) VALUES
        ('doc_after', '{"system.team":"mine"}')
    `);
    expect(await bagsOf('doc_after')).toEqual({
      tags: { 'system.team': 'mine' },
      system_tags: {},
    });
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
