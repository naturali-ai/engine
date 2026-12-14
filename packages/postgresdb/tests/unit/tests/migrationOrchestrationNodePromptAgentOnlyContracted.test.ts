import type { RunResult, Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_node_prompt_contracted_${process.pid}`;
const EXPAND = '2026-12-13-orchestration-node-prompt-agent-only';
const NAME = '2026-12-14-orchestration-node-prompt-agent-only-contracted';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

afterAll(async () => {
  await dropDatabase(DATABASE);
});

describe(NAME, () => {
  let client: Sequelize;
  let firstRun: RunResult;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE orchestrations (id serial PRIMARY KEY, nodes json NOT NULL);
      CREATE TABLE orchestration_versions (
        id serial PRIMARY KEY, orchestration_id integer, version integer,
        config json NOT NULL);
    `);
    await runnerFor({ client }).run({ names: [EXPAND] });
    // What the previous release writes after the expand ran.
    await client.query(`
      INSERT INTO orchestrations (nodes) VALUES
        ('[{"id":"a","type":"agent","prompt":"Go."},{"id":"t","type":"transform","prompt":"x","expression":1}]');
      INSERT INTO orchestration_versions (orchestration_id, version, config) VALUES
        (1, 1, '{"nodes":[{"id":"k","type":"knowledge","prompt":"x"}],"edges":[]}');
    `);
    firstRun = await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
  });

  test('a database holding a stray prompt runs it', () => {
    expect(firstRun.applied).toEqual([NAME]);
  });

  test('no stored non-agent node keeps prompt', async () => {
    expect(
      await selectRows({ client, sql: 'SELECT nodes FROM orchestrations' })
    ).toEqual([
      {
        nodes: [
          { id: 'a', type: 'agent', prompt: 'Go.' },
          { id: 't', type: 'transform', expression: 1 },
        ],
      },
    ]);
    expect(
      await selectRows({
        client,
        sql: 'SELECT config FROM orchestration_versions',
      })
    ).toEqual([
      { config: { nodes: [{ id: 'k', type: 'knowledge' }], edges: [] } },
    ]);
  });

  test('a second run is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });
    expect(result.applied).toEqual([]);
  });
});
