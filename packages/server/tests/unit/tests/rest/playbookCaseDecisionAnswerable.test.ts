import { flushPlaybookExecutions } from 'src/lib/playbookWorker';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { approvalAnswer } from '../../fixtures/approvalDecisions';
import { testGrant } from '../../fixtures/bootstrap';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import {
  authenticatedTestClient,
  loginAs,
  workAuthorityOf,
  workClient,
} from '../../testClient';

/**
 * Beside each pending decision, a case says whether the caller reading it may
 * answer it, as `POST /decisions/{decision_id}/answer` would decide.
 */

const amountInput = (source: unknown) => {
  return { name: 'amount', schema: { type: 'number' }, required: true, source };
};

const decisionNode = (id: string) => {
  return {
    id,
    title: id,
    kind: 'decision',
    final: true,
    inputs: [amountInput({ node_id: 'revenue', field: 'output.amount' })],
  };
};

/** Revenue is collected, then a person decides `approve` and `sign` on it. */
const DEFINITION = {
  nodes: [
    {
      id: 'revenue',
      title: 'Revenue',
      kind: 'collect',
      inputs: [amountInput('manual')],
    },
    decisionNode('approve'),
    decisionNode('sign'),
  ],
};

/** Its decision reads the subject alone, so a create opens it. */
const OPENS_DECIDING = {
  subject: { schema: { type: 'string' } },
  nodes: [
    {
      id: 'approve',
      title: 'Approve the client',
      kind: 'decision',
      final: true,
      inputs: [
        {
          name: 'client',
          schema: { type: 'string' },
          required: true,
          source: { case: 'subject' },
        },
      ],
    },
  ],
};

const ANSWER = 'deciders:AnswerDecision';

type CaseNode = {
  id: string;
  decision_id: string | null;
  decision_answerable: boolean | null;
};

type Condition = Record<string, Record<string, string>>;

const grant = (denied?: Condition) => {
  return {
    statement: [
      {
        effect: 'Allow',
        action: ['playbooks:*', 'deciders:*'],
      },
      ...(denied
        ? [{ effect: 'Deny', action: [ANSWER], condition: denied }]
        : []),
    ],
  };
};

const answerableByNode = (body: { nodes: CaseNode[] }) => {
  return Object.fromEntries(
    body.nodes.map((node) => {
      return [node.id, node.decision_answerable];
    })
  );
};

describe('A playbook case says whether the caller may answer its decisions', () => {
  let turn: AgentToolTurn;
  let playbookId: string;
  let subjectPlaybookId: string;
  let seq = 0;

  const newPlaybook = async (definition: unknown) => {
    const res = await turn
      .api()
      .post('/api/v1/playbooks')
      .send({
        policy_ids: await testGrant({ token: turn.adminToken }),
        project_id: turn.projectId,
        name: turn.unique('answerable'),
        definition,
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const newCase = async () => {
    const res = await createPlaybookCase({
      client: turn.api(),
      playbookId,
      body: { subject: turn.unique('client') },
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const amount = (value: number) => {
    return {
      inputs: [
        {
          node_id: 'revenue',
          name: 'amount',
          value,
          expected_revision: null,
        },
      ],
    };
  };

  /** A case whose `approve` and `sign` decisions are both pending. */
  const decidingCase = async () => {
    const caseId = await newCase();
    const res = await turn
      .api()
      .post(`/api/v1/playbook-cases/${caseId}/inputs`)
      .send(amount(5));
    expect(res.status).toBe(200);
    await flushPlaybookExecutions();
    return caseId;
  };

  const callerWith = async (document: object) => {
    seq += 1;
    const username = `answerable${seq}`;
    const user = await turn
      .api()
      .post('/api/v1/users')
      .send({ username, password: `${username}pass` });
    const attached = await turn
      .api()
      .put(`/api/v1/users/${user.body.id}/policies`)
      .send({ policy_ids: [await turn.createPolicy(document)] });
    expect(attached.status).toBeLessThan(300);
    return authenticatedTestClient(await loginAs(username, `${username}pass`));
  };

  type Client =
    ReturnType<typeof authenticatedTestClient> | ReturnType<typeof workClient>;

  /** Each decision node's field, and what answering it then responds. */
  const readThenAnswer = async (args: { client: Client; caseId: string }) => {
    const read = await args.client.get(`/api/v1/playbook-cases/${args.caseId}`);
    expect(read.status).toBe(200);
    const statuses: Record<string, number> = {};
    for (const node of read.body.nodes as CaseNode[]) {
      if (!node.decision_id) continue;
      const res = await args.client
        .post(`/api/v1/decisions/${node.decision_id}/answer`)
        .send(approvalAnswer({ approved: false, reason: 'no' }));
      statuses[node.id] = res.status;
    }
    return { answerable: answerableByNode(read.body), statuses };
  };

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'answerable' });
    playbookId = await newPlaybook(DEFINITION);
    subjectPlaybookId = await newPlaybook(OPENS_DECIDING);
  });

  afterAll(async () => {
    await turn.close();
  });

  describe('GET /api/v1/playbook-cases/{case_id}', () => {
    test('is null with no decision pending', async () => {
      const res = await turn
        .api()
        .get(`/api/v1/playbook-cases/${await newCase()}`);

      expect(res.status).toBe(200);
      expect(answerableByNode(res.body)).toEqual({
        revenue: null,
        approve: null,
        sign: null,
      });
    });

    test('is true for a caller its policies allow', async () => {
      const client = await callerWith(grant());

      expect(
        await readThenAnswer({ client, caseId: await decidingCase() })
      ).toEqual({
        answerable: { revenue: null, approve: true, sign: true },
        statuses: { approve: 200, sign: 200 },
      });
    });

    test('is false for a caller holding only the read', async () => {
      const client = await callerWith({
        statement: [{ effect: 'Allow', action: ['playbooks:GetPlaybookCase'] }],
      });

      const { answerable } = await readThenAnswer({
        client,
        caseId: await decidingCase(),
      });

      expect(answerable).toEqual({
        revenue: null,
        approve: false,
        sign: false,
      });
    });

    test('is false under a Deny on deciders:Source', async () => {
      const client = await callerWith(
        grant({
          StringLike: {
            'deciders:Source': `srn:project/${turn.projectId}/playbook/${playbookId}/*`,
          },
        })
      );

      expect(
        await readThenAnswer({ client, caseId: await decidingCase() })
      ).toEqual({
        answerable: { revenue: null, approve: false, sign: false },
        statuses: { approve: 403, sign: 403 },
      });
    });

    test('is false on the one node a Deny on deciders:SourceNode names', async () => {
      const client = await callerWith(
        grant({ StringEquals: { 'deciders:SourceNode': 'sign' } })
      );

      expect(
        await readThenAnswer({ client, caseId: await decidingCase() })
      ).toEqual({
        answerable: { revenue: null, approve: true, sign: false },
        statuses: { approve: 200, sign: 403 },
      });
    });

    test("is false to the case's own work, which never answers it", async () => {
      const caseId = await decidingCase();
      const me = await turn.api().get('/api/v1/users/me');
      const client = workClient(
        workAuthorityOf({
          project: turn.projectId,
          user: me.body.id,
          work: caseId,
        })
      );

      expect(await readThenAnswer({ client, caseId })).toEqual({
        answerable: { revenue: null, approve: false, sign: false },
        statuses: { approve: 403, sign: 403 },
      });
    });
  });

  describe("an agent's builtin read", () => {
    test('answers by the policies the agent runs under', async () => {
      const caseId = await decidingCase();
      const tool = await turn.createTool({
        type: 'builtin',
        execute: undefined,
        parameters: undefined,
        actions: ['get-playbook-case', 'answer-decision'],
      });
      const agentId = await turn.createAgent({
        tool_bindings: [{ tool_id: tool.id }],
        policy_ids: [
          await turn.createPolicy({
            statement: [
              { effect: 'Allow', action: ['*'] },
              {
                effect: 'Deny',
                action: [ANSWER],
                condition: { StringEquals: { 'deciders:SourceNode': 'sign' } },
              },
            ],
          }),
        ],
      });

      const { results } = await turn.generate({
        agentId,
        calls: [
          {
            name: `${tool.name}_get-playbook-case`,
            args: { case_id: caseId },
          },
        ],
      });

      expect(
        answerableByNode(results[0] as unknown as { nodes: CaseNode[] })
      ).toEqual({ revenue: null, approve: true, sign: false });
    });
  });

  describe('the answers of a create and a write', () => {
    test.each([
      ['allowed', undefined, true],
      [
        'denied',
        { StringEquals: { 'deciders:SourceType': 'playbook_case' } },
        false,
      ],
    ] as const)(
      'a create answers it for a caller %s',
      async (_name, denied, answerable) => {
        const client = await callerWith(grant(denied));

        const actor = await turn
          .api()
          .post('/api/v1/actors')
          .send({ project_id: turn.projectId, name: turn.unique('actor') });

        const res = await createPlaybookCase({
          client,
          playbookId: subjectPlaybookId,
          body: {
            subject: turn.unique('client'),
            actor_id: actor.body.id,
            view: 'changes',
          },
        });

        expect(res.status).toBe(201);
        const [node] = res.body.nodes as CaseNode[];
        expect(node).toMatchObject({
          decision_id: expect.stringMatching(/^dec_/),
          decision_answerable: answerable,
        });
        expect(res.body.next.decisions).toEqual([
          {
            node_id: 'approve',
            decision_id: node.decision_id,
            decision_answerable: answerable,
          },
        ]);
      }
    );

    test('a write, a pause, a resume and an upgrade answer it', async () => {
      const client = await callerWith(
        grant({ StringEquals: { 'deciders:SourceNode': 'sign' } })
      );
      const caseId = await newCase();
      const call = (action: string, body: object = {}) => {
        return client
          .post(`/api/v1/playbook-cases/${caseId}/${action}`)
          .send(body);
      };

      const answers = [
        await call('inputs', { ...amount(5), wait: true }),
        await call('pause'),
        await call('resume'),
        await call('upgrade'),
      ];

      for (const res of answers) {
        expect(res.status).toBe(200);
        expect(answerableByNode(res.body)).toEqual({
          revenue: null,
          approve: true,
          sign: false,
        });
      }
    });

    test('the audit entry of a write names no check to answer', async () => {
      const client = await callerWith(
        grant({ StringEquals: { 'deciders:SourceNode': 'sign' } })
      );
      const caseId = await newCase();

      const res = await client
        .post(`/api/v1/playbook-cases/${caseId}/inputs`)
        .send({ ...amount(5), wait: true });

      expect(res.status).toBe(200);
      expect(answerableByNode(res.body)).toMatchObject({ sign: false });
      const log = await turn
        .api()
        .get(`/api/v1/audit-log?resource_public_id=${caseId}`);
      const entry = (log.body.data as { action: string }[]).find((each) => {
        return each.action === 'playbooks:WritePlaybookCaseInputs';
      });
      expect(entry).toBeDefined();
      expect(JSON.stringify(log.body.data)).not.toContain(ANSWER);
    });
  });
});
