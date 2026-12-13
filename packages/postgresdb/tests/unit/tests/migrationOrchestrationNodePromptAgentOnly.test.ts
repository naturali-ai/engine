import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { withoutStrayPrompts } from '../../../src/migrations/2026-12-13-orchestrationNodePromptAgentOnly';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_node_prompt_${process.pid}`;
const NAME = '2026-12-13-orchestration-node-prompt-agent-only';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

describe('withoutStrayPrompts', () => {
  test('drops prompt from every node but an agent node, keeping key order', () => {
    const nodes = withoutStrayPrompts([
      { id: 'a', type: 'agent', prompt: 'Summarize.', agentId: 'agt_1' },
      { id: 't', prompt: 'ignored', type: 'transform', expression: 1 },
      { id: 'd', type: 'delay', duration: '1s' },
    ]);

    expect(JSON.stringify(nodes)).toBe(
      JSON.stringify([
        { id: 'a', type: 'agent', prompt: 'Summarize.', agentId: 'agt_1' },
        { id: 't', type: 'transform', expression: 1 },
        { id: 'd', type: 'delay', duration: '1s' },
      ])
    );
  });
});

afterAll(async () => {
  await dropDatabase(DATABASE);
});

describe(NAME, () => {
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE orchestrations (id serial PRIMARY KEY, nodes json NOT NULL);
      INSERT INTO orchestrations (nodes) VALUES
        ('[{"id":"a","type":"agent","prompt":"Go."},{"id":"t","type":"transform","prompt":"x","expression":1}]'),
        ('[{"id":"a","type":"agent","prompt":"Go."}]');
      CREATE TABLE orchestration_versions (
        id serial PRIMARY KEY, orchestration_id integer, version integer,
        config json NOT NULL);
      INSERT INTO orchestration_versions (orchestration_id, version, config) VALUES
        (1, 1, '{"nodes":[{"id":"k","type":"knowledge","prompt":"x"}],"edges":[]}');
    `);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
  });

  test('stored graphs keep an agent prompt and drop every other', async () => {
    const rows = await selectRows({
      client,
      sql: 'SELECT nodes FROM orchestrations ORDER BY id',
    });

    expect(
      rows.map((row) => {
        return row.nodes;
      })
    ).toEqual([
      [
        { id: 'a', type: 'agent', prompt: 'Go.' },
        { id: 't', type: 'transform', expression: 1 },
      ],
      [{ id: 'a', type: 'agent', prompt: 'Go.' }],
    ]);
  });

  test('archived versions drop it from non-agent nodes', async () => {
    const [version] = await selectRows({
      client,
      sql: 'SELECT config FROM orchestration_versions',
    });

    expect(version.config).toEqual({
      nodes: [{ id: 'k', type: 'knowledge' }],
      edges: [],
    });
  });

  test('a second run is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
