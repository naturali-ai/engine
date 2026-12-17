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

const DATABASE = `naturali_engine_migration_system_tags_${process.pid}`;
const NAME = '2026-12-17-system-tags';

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
    await client.query(`
      INSERT INTO documents (public_id, tags) VALUES
        ('doc_turn', '{"system.conversation":"conv_1","system.actor":"actor_1","system.role":"user","topic":"billing"}'),
        ('doc_plain', '{"team":"finance"}'),
        ('doc_null', NULL);
      INSERT INTO memories (public_id, tags) VALUES
        ('mem_fact', '{"system.conversation":"conv_1","topic":"renewal"}');

      CREATE TABLE policies (id serial PRIMARY KEY, document jsonb NOT NULL);
      INSERT INTO policies (document) VALUES
        ('{"statement":[{"effect":"Allow","action":["documents:GetDocument"],"condition":{"StringEquals":{"iam:ResourceTag/system.actor":"\${iam:ActorId}","iam:ResourceTag/team":"finance"}}}]}'),
        ('{"statement":[{"effect":"Allow","action":["documents:GetDocument"],"condition":{"StringEquals":{"iam:ResourceTag/team":"finance"}}}]}');
    `);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  const bagsOf = async (args: {
    table: string;
    publicId: string;
  }): Promise<Bags> => {
    const [row] = await selectRows<Bags>({
      client,
      sql: `SELECT tags, system_tags FROM ${args.table}
             WHERE public_id = '${args.publicId}'`,
    });
    return row;
  };

  test('adds system_tags beside tags on every tagged table', async () => {
    for (const table of TAGGED_TABLES) {
      expect(await columnType({ client, table, column: 'system_tags' })).toBe(
        'jsonb'
      );
    }
  });

  test('moves system.* keys from tags into system_tags, unprefixed', async () => {
    expect(await bagsOf({ table: 'documents', publicId: 'doc_turn' })).toEqual({
      tags: { topic: 'billing' },
      system_tags: { conversation: 'conv_1', actor: 'actor_1', role: 'user' },
    });
    expect(await bagsOf({ table: 'memories', publicId: 'mem_fact' })).toEqual({
      tags: { topic: 'renewal' },
      system_tags: { conversation: 'conv_1' },
    });
  });

  test('a row with no system key keeps its tags and gets an empty bag', async () => {
    expect(await bagsOf({ table: 'documents', publicId: 'doc_plain' })).toEqual(
      { tags: { team: 'finance' }, system_tags: {} }
    );
    expect(await bagsOf({ table: 'documents', publicId: 'doc_null' })).toEqual({
      tags: null,
      system_tags: {},
    });
  });

  test('a row the previous release inserts has its system.* keys moved', async () => {
    await client.query(`
      INSERT INTO documents (public_id, tags) VALUES
        ('doc_previous', '{"system.conversation":"conv_2","system.role":"assistant","topic":"x"}')
    `);
    expect(
      await bagsOf({ table: 'documents', publicId: 'doc_previous' })
    ).toEqual({
      tags: { topic: 'x' },
      system_tags: { conversation: 'conv_2', role: 'assistant' },
    });
  });

  test('a row this release inserts keeps a system.* tag the tenant wrote', async () => {
    await client.query(`
      INSERT INTO documents (public_id, tags, system_tags) VALUES
        ('doc_current', '{"system.team":"mine"}', '{"conversation":"conv_3"}')
    `);
    expect(
      await bagsOf({ table: 'documents', publicId: 'doc_current' })
    ).toEqual({
      tags: { 'system.team': 'mine' },
      system_tags: { conversation: 'conv_3' },
    });
  });

  test('stored policy conditions read the system tag', async () => {
    const rows = await selectRows<{ document: { statement: unknown[] } }>({
      client,
      sql: 'SELECT document FROM policies ORDER BY id',
    });
    expect(
      rows.map((row) => {
        return row.document;
      })
    ).toEqual([
      {
        statement: [
          {
            effect: 'Allow',
            action: ['documents:GetDocument'],
            condition: {
              StringEquals: {
                'iam:SystemTag/actor': '${iam:ActorId}',
                'iam:ResourceTag/team': 'finance',
              },
            },
          },
        ],
      },
      {
        statement: [
          {
            effect: 'Allow',
            action: ['documents:GetDocument'],
            condition: {
              StringEquals: { 'iam:ResourceTag/team': 'finance' },
            },
          },
        ],
      },
    ]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
