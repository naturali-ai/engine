import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { rewriteGraph } from '../../../src/migrations/decisionNodeRewrite';
import { rewriteHumanInputGrants } from '../../../src/migrations/humanInputGrantRewrite';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_decision_nodes_${process.pid}`;
const NAME = '2026-12-12-decision-nodes';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

const VALUE_QUESTION = (instructions: string, schema: object) => {
  return Object.fromEntries([
    ['type', 'value'],
    ['name', 'input'],
    ['instructions', instructions],
    ['schema', schema],
  ]);
};

describe('rewriteGraph', () => {
  test('a human node asks one value question of a person, and paths reading its output follow it', () => {
    const graph = rewriteGraph({
      casing: 'camel',
      nodes: [
        {
          id: 'ask',
          type: 'human',
          prompt: 'Ship where?',
          options: ['a'],
          inputMapping: { order: { var: 'input.order' } },
          stateMapping: { 'state.city': { var: 'output.city' } },
        },
        {
          id: 'next',
          type: 'transform',
          expression: { var: ['nodes.ask.city', 'none'] },
        },
      ],
      outputMapping: { city: { var: 'state.nodes.ask.city' } },
    });

    expect(graph).toEqual({
      nodes: [
        {
          id: 'ask',
          type: 'decision',
          questions: [VALUE_QUESTION('Ship where?', { type: 'object' })],
          answerer: { type: 'person' },
          input: { order: { var: 'input.order' } },
          expiresIn: 2592000,
          stateMapping: { 'state.city': { var: 'output.input.value.city' } },
        },
        {
          id: 'next',
          type: 'transform',
          expression: { var: ['nodes.ask.input.value.city', 'none'] },
        },
      ],
      outputMapping: { city: { var: 'state.nodes.ask.input.value.city' } },
    });
  });

  test('a snake_case human node carries its output_schema as the question schema', () => {
    const schema = { type: 'object', required: ['ok'] };
    const { nodes } = rewriteGraph({
      casing: 'snake',
      nodes: [{ id: 'ask', type: 'human', output_schema: schema }],
      outputMapping: null,
    });

    expect(nodes).toEqual([
      {
        id: 'ask',
        type: 'decision',
        questions: [VALUE_QUESTION('Human input required.', schema)],
        answerer: { type: 'person' },
        expires_in: 2592000,
      },
    ]);
  });

  test('a webhook node asks one value question of any object, and paths reading its output follow it', () => {
    const graph = rewriteGraph({
      casing: 'snake',
      nodes: [
        {
          id: 'hook',
          type: 'webhook',
          mode: 'receive',
          input_mapping: { order: { var: 'input.order' } },
        },
        {
          id: 'next',
          type: 'transform',
          expression: { var: 'nodes.hook.paid' },
        },
      ],
      outputMapping: null,
    });

    expect(graph.nodes).toEqual([
      {
        id: 'hook',
        type: 'decision',
        questions: [
          VALUE_QUESTION('Waiting for a callback.', { type: 'object' }),
        ],
        answerer: { type: 'person' },
        input: { order: { var: 'input.order' } },
        expires_in: 2592000,
      },
      {
        id: 'next',
        type: 'transform',
        expression: { var: 'nodes.hook.input.value.paid' },
      },
    ]);
  });

  test('an approval node proposes its tool call, its window kept in range', () => {
    const { nodes } = rewriteGraph({
      casing: 'snake',
      nodes: [
        {
          id: 'gate',
          type: 'approval',
          tool_id: 'tool_1',
          arguments: { amount: { var: 'input.amount' } },
          reasoning: 'why',
          expires_in: 5,
        },
      ],
      outputMapping: null,
    });

    expect(nodes).toEqual([
      {
        id: 'gate',
        type: 'decision',
        proposed_action: {
          tool_id: 'tool_1',
          arguments: { amount: { var: 'input.amount' } },
        },
        reasoning: 'why',
        expires_in: 60,
      },
    ]);
  });
});

describe('rewriteHumanInputGrants', () => {
  const answer = (extra: object = {}) => {
    return {
      effect: 'Allow',
      action: ['deciders:AnswerDecision'],
      ...extra,
      condition: {
        StringEquals: { 'deciders:SourceType': 'orchestration_run' },
      },
    };
  };

  test('submitting becomes answering the decisions a run waits on', () => {
    expect(
      rewriteHumanInputGrants({
        statement: [
          {
            effect: 'Allow',
            action: [
              'orchestrations:GetRun',
              'orchestrations:SubmitHumanInput',
            ],
            resource: ['srn:project/proj_A/orchestration/*'],
          },
        ],
      })
    ).toEqual({
      statement: [
        {
          effect: 'Allow',
          action: ['orchestrations:GetRun'],
          resource: ['srn:project/proj_A/orchestration/*'],
        },
        answer({ resource: ['srn:project/proj_A/decision/*'] }),
      ],
    });
  });

  test('a module wildcard keeps its statement and gains the answer once', () => {
    const once = rewriteHumanInputGrants({
      statement: [{ effect: 'Allow', action: ['orchestrations:*'] }],
    });

    expect(once).toEqual({
      statement: [{ effect: 'Allow', action: ['orchestrations:*'] }, answer()],
    });
    expect(rewriteHumanInputGrants(once)).toEqual(once);
  });

  test.each([
    ['Allow', 'srn:project/proj_A/orchestration/orc_1'],
    ['Deny', 'srn:project/proj_A/orchestration/orc_1/*'],
  ] as const)(
    'a %s narrowed to one orchestration carries over to its decisions alone',
    (effect, resource) => {
      expect(
        rewriteHumanInputGrants({
          statement: [
            {
              effect,
              action: ['orchestrations:SubmitHumanInput'],
              resource,
            },
          ],
        })
      ).toEqual({
        statement: [
          {
            effect,
            action: ['deciders:AnswerDecision'],
            resource: 'srn:project/proj_A/decision/*',
            condition: {
              StringEquals: { 'deciders:SourceType': 'orchestration_run' },
              StringLike: {
                'deciders:Source': 'srn:project/proj_A/orchestration/orc_1/*',
              },
            },
          },
        ],
      });
    }
  );

  test('a statement that already reaches answering stays as it is', () => {
    const doc = { statement: [{ effect: 'Allow', action: ['*'] }] };
    expect(rewriteHumanInputGrants(doc)).toEqual(doc);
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
      CREATE TABLE orchestrations (
        id serial PRIMARY KEY, nodes json NOT NULL, output_mapping json);
      INSERT INTO orchestrations (nodes, output_mapping) VALUES
        ('[{"id":"ask","type":"human","prompt":"Ok?"},{"id":"gate","type":"approval","toolId":"tool_1"}]', NULL),
        ('[{"id":"t","type":"transform","expression":1}]', NULL),
        ('[{"id":"hook","type":"webhook","mode":"receive"}]', NULL);
      CREATE TABLE orchestration_versions (
        id serial PRIMARY KEY, orchestration_id integer, version integer,
        config json NOT NULL);
      INSERT INTO orchestration_versions (orchestration_id, version, config) VALUES
        (1, 1, '{"nodes":[{"id":"ask","type":"human","prompt":"Ok?"},{"id":"gate","type":"approval","tool_id":"tool_1"}],"edges":[]}'),
        (3, 1, '{"nodes":[{"id":"hook","type":"webhook","mode":"receive"}],"edges":[]}');
      CREATE TABLE orchestration_runs (
        id serial PRIMARY KEY, public_id varchar(32), project_id integer,
        orchestration_id integer, orchestration_version integer,
        status varchar(32), required_action json, authority json);
      INSERT INTO orchestration_runs (public_id, project_id, orchestration_id,
        orchestration_version, status, required_action) VALUES
        ('orun_human', 7, 1, 1, 'awaiting_input',
         '{"type":"human_input","nodeId":"ask","prompt":"Ok?","context":{"a":1}}'),
        ('orun_approval', 7, 1, 1, 'awaiting_input',
         '{"type":"approval","nodeId":"gate","approvalId":"dec_held","expiresAt":"2026-12-13T00:00:00.000Z"}'),
        ('orun_hook', 7, 3, 1, 'awaiting_input',
         '{"type":"webhook_receive","nodeId":"hook","prompt":"Waiting for webhook callback.","context":{}}'),
        ('orun_done', 7, 1, 1, 'completed', NULL);
      CREATE TABLE decisions (
        id serial PRIMARY KEY, public_id varchar(32) NOT NULL,
        project_id integer NOT NULL, questions json, status varchar(255),
        answerer_type varchar(16), expires_at timestamptz, input json,
        source_type varchar(32), source_id varchar(32),
        source_node varchar(255), created_at timestamptz,
        updated_at timestamptz);
      CREATE TABLE policies (id serial PRIMARY KEY, document json NOT NULL);
      INSERT INTO policies (document) VALUES
        ('{"statement":[{"effect":"Allow","action":["orchestrations:SubmitHumanInput"]}]}');
    `);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
  });

  test('stored graphs and versions hold decision nodes', async () => {
    const [graph] = await selectRows({
      client,
      sql: 'SELECT nodes FROM orchestrations WHERE id = 1',
    });
    const [version] = await selectRows({
      client,
      sql: 'SELECT config FROM orchestration_versions',
    });

    expect(
      (graph.nodes as Array<{ type: string }>).map((node) => {
        return node.type;
      })
    ).toEqual(['decision', 'decision']);
    expect(
      (version.config as { nodes: Array<Record<string, unknown>> }).nodes[1]
    ).toEqual({
      id: 'gate',
      type: 'decision',
      proposed_action: { tool_id: 'tool_1' },
    });
  });

  test('a stored webhook node is a decision node', async () => {
    const [graph] = await selectRows({
      client,
      sql: 'SELECT nodes FROM orchestrations WHERE id = 3',
    });

    expect(graph.nodes).toEqual([
      {
        id: 'hook',
        type: 'decision',
        questions: [
          VALUE_QUESTION('Waiting for a callback.', { type: 'object' }),
        ],
        answerer: { type: 'person' },
        expiresIn: 2592000,
      },
    ]);
  });

  test('a run waiting on a callback waits on a pending decision sourced on it', async () => {
    const [decision] = await selectRows({
      client,
      sql: `SELECT public_id, questions, source_id, source_node
              FROM decisions WHERE source_id = 'orun_hook'`,
    });
    const [run] = await selectRows({
      client,
      sql: `SELECT required_action FROM orchestration_runs
             WHERE public_id = 'orun_hook'`,
    });

    expect(decision).toEqual({
      public_id: expect.stringMatching(/^dec_/),
      questions: [
        VALUE_QUESTION('Waiting for a callback.', { type: 'object' }),
      ],
      source_id: 'orun_hook',
      source_node: 'hook',
    });
    expect(run.required_action).toEqual({
      type: 'decision',
      nodeId: 'hook',
      decisionId: decision.public_id,
      expiresAt: expect.any(String),
    });
  });

  test('a run waiting on human input waits on a pending decision sourced on it', async () => {
    const [decision] = await selectRows({
      client,
      sql: `SELECT public_id, project_id, status, answerer_type, input,
                   questions, source_type, source_id, source_node
              FROM decisions WHERE source_id = 'orun_human'`,
    });
    const [run] = await selectRows({
      client,
      sql: `SELECT required_action FROM orchestration_runs
             WHERE public_id = 'orun_human'`,
    });

    expect(decision).toEqual({
      public_id: expect.stringMatching(/^dec_/),
      project_id: 7,
      status: 'pending',
      answerer_type: 'person',
      input: { a: 1 },
      questions: [VALUE_QUESTION('Ok?', { type: 'object' })],
      source_type: 'orchestration_run',
      source_id: 'orun_human',
      source_node: 'ask',
    });
    expect(run.required_action).toEqual({
      type: 'decision',
      nodeId: 'ask',
      decisionId: decision.public_id,
      expiresAt: expect.any(String),
    });
  });

  test('a run waiting on an approval waits on the decision it holds', async () => {
    const [run] = await selectRows({
      client,
      sql: `SELECT required_action FROM orchestration_runs
             WHERE public_id = 'orun_approval'`,
    });

    expect(run.required_action).toEqual({
      type: 'decision',
      nodeId: 'gate',
      decisionId: 'dec_held',
      expiresAt: '2026-12-13T00:00:00.000Z',
    });
  });

  test('stored SubmitHumanInput grants name AnswerDecision', async () => {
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
