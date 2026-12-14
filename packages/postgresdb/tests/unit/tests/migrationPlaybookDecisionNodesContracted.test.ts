import type { RunResult, Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_playbook_decision_nodes_contracted_${process.pid}`;
const EXPAND = '2026-12-12-playbook-decision-nodes';
const NAME = '2026-12-13-playbook-decision-nodes-contracted';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

const CONFIRM_NODES = [
  { id: 'a', kind: 'collect' },
  { id: 'b', kind: 'confirm', after: ['a'] },
];

const DECISION_NODES = [
  { id: 'a', kind: 'collect' },
  { id: 'b', kind: 'decision', after: ['a'] },
];

const playbookTemplate = (nodes: object[]) => {
  return {
    resources: {
      flow: { type: 'playbook', properties: { definition: { nodes } } },
      other: { type: 'agent', properties: { nodes: [{ kind: 'confirm' }] } },
    },
  };
};

const ANSWER = {
  effect: 'Allow',
  action: ['deciders:AnswerDecision'],
  condition: { StringEquals: { 'deciders:SourceType': 'playbook_case' } },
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
      CREATE TABLE policies (id serial PRIMARY KEY, document json NOT NULL);
      CREATE TABLE playbooks (id serial PRIMARY KEY, definition json NOT NULL);
      CREATE TABLE playbook_versions (
        id serial PRIMARY KEY, config json NOT NULL);
      CREATE TABLE formations (id serial PRIMARY KEY, template json);
      CREATE TABLE formation_resources (
        id serial PRIMARY KEY, resource_type varchar(255) NOT NULL,
        last_applied_properties json);
    `);
    await runnerFor({ client }).run({ names: [EXPAND] });
    // What the previous release writes after the expand ran.
    const insert = (sql: string, values: object[]) => {
      return client.query(sql, {
        bind: values.map((value) => {
          return JSON.stringify(value);
        }),
      });
    };
    await insert('INSERT INTO policies (document) VALUES ($1)', [
      {
        statement: [
          { effect: 'Allow', action: ['playbooks:ConfirmPlaybookCaseNode'] },
        ],
      },
    ]);
    await insert('INSERT INTO playbooks (definition) VALUES ($1), ($2)', [
      { nodes: CONFIRM_NODES },
      { nodes: DECISION_NODES },
    ]);
    await insert('INSERT INTO playbook_versions (config) VALUES ($1)', [
      { definition: { nodes: CONFIRM_NODES }, policy_ids: ['pol_1'] },
    ]);
    await insert('INSERT INTO formations (template) VALUES ($1)', [
      playbookTemplate(CONFIRM_NODES),
    ]);
    await insert(
      `INSERT INTO formation_resources (resource_type, last_applied_properties)
        VALUES ('playbook', $1), ('agent', $2)`,
      [
        { name: 'flow', definition: { nodes: CONFIRM_NODES } },
        { nodes: [{ kind: 'confirm' }] },
      ]
    );
    firstRun = await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
  });

  test('a database holding confirm nodes runs it', () => {
    expect(firstRun.applied).toEqual([NAME]);
  });

  test('stored playbook definitions name decision nodes', async () => {
    expect(
      await selectRows({
        client,
        sql: 'SELECT definition FROM playbooks ORDER BY id',
      })
    ).toEqual([
      { definition: { nodes: DECISION_NODES } },
      { definition: { nodes: DECISION_NODES } },
    ]);
    expect(
      await selectRows({ client, sql: 'SELECT config FROM playbook_versions' })
    ).toEqual([
      {
        config: {
          definition: { nodes: DECISION_NODES },
          policy_ids: ['pol_1'],
        },
      },
    ]);
  });

  test('playbook definitions in formations name decision nodes, other resources stay', async () => {
    expect(
      await selectRows({ client, sql: 'SELECT template FROM formations' })
    ).toEqual([{ template: playbookTemplate(DECISION_NODES) }]);
    expect(
      await selectRows({
        client,
        sql: 'SELECT last_applied_properties FROM formation_resources ORDER BY id',
      })
    ).toEqual([
      {
        last_applied_properties: {
          name: 'flow',
          definition: { nodes: DECISION_NODES },
        },
      },
      { last_applied_properties: { nodes: [{ kind: 'confirm' }] } },
    ]);
  });

  test('a confirmation grant written after the expand names the answer action', async () => {
    expect(
      await selectRows({ client, sql: 'SELECT document FROM policies' })
    ).toEqual([{ document: { statement: [ANSWER] } }]);
  });

  test('a second run is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });
    expect(result.applied).toEqual([]);
  });
});
