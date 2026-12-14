import type { RunResult, Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_decision_nodes_contracted_${process.pid}`;
const EXPAND = '2026-12-12-decision-nodes';
const NAME = '2026-12-14-decision-nodes-contracted';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

const VALUE_QUESTION = (instructions: string) => {
  return Object.fromEntries([
    ['type', 'value'],
    ['name', 'input'],
    ['instructions', instructions],
    ['schema', { type: 'object' }],
  ]);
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
      CREATE TABLE orchestrations (
        id serial PRIMARY KEY, nodes json NOT NULL, output_mapping json);
      CREATE TABLE orchestration_versions (
        id serial PRIMARY KEY, orchestration_id integer, version integer,
        config json NOT NULL);
      CREATE TABLE orchestration_runs (
        id serial PRIMARY KEY, public_id varchar(32), project_id integer,
        orchestration_id integer, orchestration_version integer,
        status varchar(32), required_action json, authority json);
      CREATE TABLE decisions (
        id serial PRIMARY KEY, public_id varchar(32) NOT NULL,
        project_id integer NOT NULL, questions json, status varchar(255),
        answerer_type varchar(16), expires_at timestamptz, input json,
        source_type varchar(32), source_id varchar(32),
        source_node varchar(255), created_at timestamptz,
        updated_at timestamptz);
      CREATE TABLE policies (id serial PRIMARY KEY, document json NOT NULL);
    `);
    await runnerFor({ client }).run({ names: [EXPAND] });
    // What the previous release writes after the expand ran.
    await client.query(`
      INSERT INTO orchestrations (nodes, output_mapping) VALUES
        ('[{"id":"ask","type":"human","prompt":"Ok?"},{"id":"hook","type":"webhook","mode":"receive"},{"id":"gate","type":"approval","toolId":"tool_1"}]', NULL),
        ('[{"id":"t","type":"transform","expression":1}]', NULL);
      INSERT INTO orchestration_versions (orchestration_id, version, config) VALUES
        (1, 1, '{"nodes":[{"id":"ask","type":"human","prompt":"Ok?"},{"id":"hook","type":"webhook","mode":"receive"},{"id":"gate","type":"approval","tool_id":"tool_1"}],"edges":[]}');
      INSERT INTO orchestration_runs (public_id, project_id, orchestration_id,
        orchestration_version, status, required_action) VALUES
        ('orun_human', 7, 1, 1, 'awaiting_input',
         '{"type":"human_input","nodeId":"ask","prompt":"Ok?","context":{"a":1}}'),
        ('orun_hook', 7, 1, 1, 'awaiting_input',
         '{"type":"webhook_receive","nodeId":"hook","prompt":"Waiting for webhook callback.","context":{}}'),
        ('orun_approval', 7, 1, 1, 'awaiting_input',
         '{"type":"approval","nodeId":"gate","approvalId":"dec_held","expiresAt":"2026-12-13T00:00:00.000Z"}');
      INSERT INTO policies (document) VALUES
        ('{"statement":[{"effect":"Allow","action":["orchestrations:SubmitHumanInput"]}]}');
    `);
    firstRun = await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
  });

  test('a database holding the old forms runs it', () => {
    expect(firstRun.applied).toEqual([NAME]);
  });

  test('stored graphs and versions hold decision nodes', async () => {
    const graphs = await selectRows({
      client,
      sql: 'SELECT nodes FROM orchestrations ORDER BY id',
    });
    const [version] = await selectRows({
      client,
      sql: 'SELECT config FROM orchestration_versions',
    });

    expect(graphs).toEqual([
      {
        nodes: [
          {
            id: 'ask',
            type: 'decision',
            questions: [VALUE_QUESTION('Ok?')],
            answerer: { type: 'person' },
            expiresIn: 2592000,
          },
          {
            id: 'hook',
            type: 'decision',
            questions: [VALUE_QUESTION('Waiting for a callback.')],
            answerer: { type: 'person' },
            expiresIn: 2592000,
          },
          {
            id: 'gate',
            type: 'decision',
            proposedAction: { toolId: 'tool_1' },
          },
        ],
      },
      { nodes: [{ id: 't', type: 'transform', expression: 1 }] },
    ]);
    expect(
      (version.config as { nodes: Array<{ type: string }> }).nodes.map(
        (node) => {
          return node.type;
        }
      )
    ).toEqual(['decision', 'decision', 'decision']);
  });

  test('every parked run waits on a decision sourced on it', async () => {
    const runs = await selectRows({
      client,
      sql: `SELECT public_id, required_action FROM orchestration_runs
             ORDER BY id`,
    });
    const decisions = await selectRows({
      client,
      sql: `SELECT public_id, source_id, source_node, questions
              FROM decisions ORDER BY source_id`,
    });

    expect(decisions).toEqual([
      {
        public_id: expect.stringMatching(/^dec_/),
        source_id: 'orun_hook',
        source_node: 'hook',
        questions: [VALUE_QUESTION('Waiting for a callback.')],
      },
      {
        public_id: expect.stringMatching(/^dec_/),
        source_id: 'orun_human',
        source_node: 'ask',
        questions: [VALUE_QUESTION('Ok?')],
      },
    ]);
    const decisionOf = (source: string) => {
      return decisions.find((row) => {
        return row.source_id === source;
      })?.public_id;
    };
    expect(runs).toEqual([
      {
        public_id: 'orun_human',
        required_action: {
          type: 'decision',
          nodeId: 'ask',
          decisionId: decisionOf('orun_human'),
          expiresAt: expect.any(String),
        },
      },
      {
        public_id: 'orun_hook',
        required_action: {
          type: 'decision',
          nodeId: 'hook',
          decisionId: decisionOf('orun_hook'),
          expiresAt: expect.any(String),
        },
      },
      {
        public_id: 'orun_approval',
        required_action: {
          type: 'decision',
          nodeId: 'gate',
          decisionId: 'dec_held',
          expiresAt: '2026-12-13T00:00:00.000Z',
        },
      },
    ]);
  });

  test('a SubmitHumanInput grant written after the expand names AnswerDecision', async () => {
    expect(
      await selectRows({ client, sql: 'SELECT document FROM policies' })
    ).toEqual([
      {
        document: {
          statement: [
            {
              effect: 'Allow',
              action: ['deciders:AnswerDecision'],
              condition: {
                StringEquals: { 'deciders:SourceType': 'orchestration_run' },
              },
            },
          ],
        },
      },
    ]);
  });

  test('a second run is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });
    expect(result.applied).toEqual([]);
    expect(
      await selectRows({
        client,
        sql: 'SELECT count(*)::int AS n FROM decisions',
      })
    ).toEqual([{ n: 2 }]);
  });
});
