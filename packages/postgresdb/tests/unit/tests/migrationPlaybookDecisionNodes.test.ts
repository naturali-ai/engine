import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { rewritePlaybookConfirmGrants } from '../../../src/migrations/playbookConfirmGrantRewrite';
import { withDecisionNodes } from '../../../src/utils/playbookDecisionNodes';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_playbook_decision_nodes_${process.pid}`;
const NAME = '2026-12-12-playbook-decision-nodes';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

const answer = (extra: object = {}) => {
  return {
    action: ['deciders:AnswerDecision'],
    ...extra,
    condition: { StringEquals: { 'deciders:SourceType': 'playbook_case' } },
  };
};

describe('rewritePlaybookConfirmGrants', () => {
  test('a confirmation grant becomes an answer grant on playbook_case decisions', () => {
    expect(
      rewritePlaybookConfirmGrants({
        statement: [
          {
            effect: 'Allow',
            action: [
              'playbooks:GetPlaybookCase',
              'playbooks:ConfirmPlaybookCaseNode',
            ],
            resource: ['srn:project/proj_1/*'],
          },
        ],
      })
    ).toEqual({
      statement: [
        {
          effect: 'Allow',
          action: ['playbooks:GetPlaybookCase'],
          resource: ['srn:project/proj_1/*'],
        },
        {
          effect: 'Allow',
          ...answer({ resource: ['srn:project/proj_1/decision/*'] }),
        },
      ],
    });
  });

  test('a module glob keeps its actions and gains the answer grant', () => {
    expect(
      rewritePlaybookConfirmGrants({
        statement: [
          {
            effect: 'Allow',
            action: ['playbooks:*'],
            resource: 'srn:project/proj_1/playbook/*',
          },
        ],
      })
    ).toEqual({
      statement: [
        {
          effect: 'Allow',
          action: ['playbooks:*'],
          resource: 'srn:project/proj_1/playbook/*',
        },
        {
          effect: 'Allow',
          ...answer({ resource: 'srn:project/proj_1/decision/*' }),
        },
      ],
    });
  });

  test('an existing condition is kept beside the source type', () => {
    expect(
      rewritePlaybookConfirmGrants({
        statement: [
          {
            effect: 'Allow',
            action: ['playbooks:ConfirmPlaybookCaseNode'],
            condition: { StringEquals: { 'iam:PrincipalType': 'user' } },
          },
        ],
      })
    ).toEqual({
      statement: [
        {
          effect: 'Allow',
          action: ['deciders:AnswerDecision'],
          condition: {
            StringEquals: {
              'iam:PrincipalType': 'user',
              'deciders:SourceType': 'playbook_case',
            },
          },
        },
      ],
    });
  });

  const narrowed = (effect: 'Allow' | 'Deny', source: string) => {
    return {
      effect,
      action: ['deciders:AnswerDecision'],
      resource: 'srn:project/proj_1/decision/*',
      condition: {
        StringEquals: { 'deciders:SourceType': 'playbook_case' },
        StringLike: { 'deciders:Source': source },
      },
    };
  };

  test.each(['Allow', 'Deny'] as const)(
    'a %s narrowed to one playbook carries over to its decisions alone',
    (effect) => {
      expect(
        rewritePlaybookConfirmGrants({
          statement: [
            {
              effect,
              action: ['playbooks:ConfirmPlaybookCaseNode'],
              resource: 'srn:project/proj_1/playbook/pbk_1',
            },
          ],
        })
      ).toEqual({
        statement: [narrowed(effect, 'srn:project/proj_1/playbook/pbk_1/*')],
      });
    }
  );

  test('a name reaching every case and a narrowed one each keep their reach', () => {
    expect(
      rewritePlaybookConfirmGrants({
        statement: [
          {
            effect: 'Allow',
            action: ['playbooks:ConfirmPlaybookCaseNode'],
            resource: [
              'srn:project/proj_1/playbook/pbk_1/playbook_case/case_1',
              'srn:project/proj_2/*',
            ],
          },
        ],
      })
    ).toEqual({
      statement: [
        {
          effect: 'Allow',
          ...answer({ resource: ['srn:project/proj_2/decision/*'] }),
        },
        {
          ...narrowed(
            'Allow',
            'srn:project/proj_1/playbook/pbk_1/playbook_case/case_1'
          ),
          resource: ['srn:project/proj_1/decision/*'],
        },
      ],
    });
  });

  test('a statement already granting the answer, or naming no confirmation, stays', () => {
    const all = { statement: [{ effect: 'Allow', action: ['*'] }] };
    const other = {
      statement: [{ effect: 'Allow', action: ['agents:GetAgent'] }],
    };
    expect(rewritePlaybookConfirmGrants(all)).toEqual(all);
    expect(rewritePlaybookConfirmGrants(other)).toEqual(other);
  });
});

describe('withDecisionNodes', () => {
  // expand-contract: 2026-12-12-playbook-decision-nodes
  test('reads a stored confirm node as a decision node', () => {
    expect(
      withDecisionNodes({
        nodes: [
          { id: 'a', kind: 'collect' },
          { id: 'b', kind: 'confirm' },
        ],
      })
    ).toEqual({
      nodes: [
        { id: 'a', kind: 'collect' },
        { id: 'b', kind: 'decision' },
      ],
    });
  });

  test('returns any other value as it is', () => {
    const definition = { nodes: [{ id: 'a', kind: 'decision' }] };
    expect(withDecisionNodes(definition)).toBe(definition);
    expect(withDecisionNodes(null)).toBeNull();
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
      CREATE TABLE policies (id serial PRIMARY KEY, document json NOT NULL);
      INSERT INTO policies (document) VALUES
        ('{"statement":[{"effect":"Allow","action":["playbooks:ConfirmPlaybookCaseNode"]}]}'),
        ('{"statement":[{"effect":"Allow","action":["agents:GetAgent"]}]}');
    `);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
  });

  test('stored confirmation grants name the answer action', async () => {
    expect(
      await selectRows({
        client,
        sql: 'SELECT document FROM policies ORDER BY id',
      })
    ).toEqual([
      { document: { statement: [{ effect: 'Allow', ...answer() }] } },
      {
        document: {
          statement: [{ effect: 'Allow', action: ['agents:GetAgent'] }],
        },
      },
    ]);
  });

  test('a second run is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });
    expect(result.applied).toEqual([]);
  });
});
