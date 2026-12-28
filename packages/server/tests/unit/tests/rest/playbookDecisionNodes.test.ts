import { eventBus, type NaturaliEngineEvent } from 'src/lib/eventBus';
import { flushPlaybookExecutions } from 'src/lib/playbookWorker';

import {
  approvalAnswer,
  expireDueDecisions,
} from '../../fixtures/approvalDecisions';
import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import {
  type ChatCompletionsStub,
  startChatCompletionsStub,
} from '../../fixtures/chatCompletionsStub';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import {
  authenticatedTestClient,
  loginAs,
  testClient,
  workAuthorityOf,
  workAuthorityOfToken,
  workClient,
} from '../../testClient';

const CASE_ACTIONS = [
  'playbooks:CreatePlaybookCase',
  'playbooks:GetPlaybookCase',
  'playbooks:WritePlaybookCaseInputs',
  'playbooks:ListPlaybookCaseEntries',
  'deciders:GetDecision',
  'deciders:ListDecisions',
  'deciders:AnswerDecision',
];

const amountInput = (source: unknown) => {
  return { name: 'amount', schema: { type: 'number' }, required: true, source };
};

/** Revenue is collected, approved by a person, then priced from the approval. */
const definitionWith = (args: { doubleToolId: string; expiresIn?: number }) => {
  return {
    nodes: [
      {
        id: 'revenue',
        title: 'Revenue',
        kind: 'collect',
        inputs: [amountInput('manual')],
      },
      {
        id: 'approve',
        title: 'Approve the revenue',
        kind: 'decision',
        ...(args.expiresIn !== undefined && { expires_in: args.expiresIn }),
        inputs: [amountInput({ node_id: 'revenue', field: 'output.amount' })],
      },
      {
        id: 'pricing',
        title: 'Pricing',
        kind: 'execute',
        final: true,
        inputs: [amountInput({ node_id: 'approve', field: 'output.amount' })],
        executor: {
          type: 'tool',
          id: args.doubleToolId,
          input: { value: { var: 'amount' } },
        },
      },
    ],
  };
};

type CaseNode = {
  id: string;
  state: string;
  decision_id: string | null;
  output: { value: unknown } | null;
  blocked_by: string[];
};

describe('Playbook decision nodes', () => {
  let stub: ChatCompletionsStub;
  let adminToken: string;
  let userToken: string;
  let noPermToken: string;
  let projectId: string;
  let doubleToolId: string;
  let playbookId: string;
  let expiringPlaybookId: string;
  let seq = 0;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };

  const newCase = async (playbook = playbookId) => {
    seq += 1;
    const res = await createPlaybookCase({
      client: asAdmin(),
      playbookId: playbook,
      body: { subject: `decision-${seq}` },
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const writeAmount = async (caseId: string, value: number) => {
    const current = await asAdmin().get(`/api/v1/playbook-cases/${caseId}`);
    const res = await asAdmin()
      .post(`/api/v1/playbook-cases/${caseId}/inputs`)
      .send({
        inputs: [
          {
            node_id: 'revenue',
            name: 'amount',
            value,
            expected_revision: current.body.nodes[0].inputs[0].revision,
          },
        ],
      });
    expect(res.status).toBe(200);
    await flushPlaybookExecutions();
  };

  const nodeOf = async (caseId: string, key: string): Promise<CaseNode> => {
    const res = await asAdmin().get(`/api/v1/playbook-cases/${caseId}`);
    return (res.body.nodes as CaseNode[]).find((node) => {
      return node.id === key;
    })!;
  };

  const decisionOf = async (caseId: string): Promise<string> => {
    const { decision_id: id } = await nodeOf(caseId, 'approve');
    expect(id).toEqual(expect.stringMatching(/^dec_/));
    return id!;
  };

  const answer = async (args: {
    id: string;
    approved: boolean;
    reason?: string;
    token?: string;
  }) => {
    const res = await authenticatedTestClient(args.token ?? userToken)
      .post(`/api/v1/decisions/${args.id}/answer`)
      .send(approvalAnswer({ approved: args.approved, reason: args.reason }));
    await flushPlaybookExecutions();
    return res;
  };

  const createPlaybook = async (definition: unknown) => {
    seq += 1;
    return asAdmin()
      .post('/api/v1/playbooks')
      .send({
        policy_ids: await testGrant({ token: adminToken }),
        project_id: projectId,
        name: `decision-nodes-${seq}`,
        definition,
      });
  };

  beforeAll(async () => {
    stub = await startChatCompletionsStub({
      routes: {
        '/double': (request) => {
          return { body: { doubled: Number(request.body.value) * 2 } };
        },
      },
    });
    const setup = await setupProjectWithUsers({
      prefix: 'playbookdecision',
      policyActions: CASE_ACTIONS,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    noPermToken = setup.noPermToken!;
    projectId = setup.projectId;

    const tool = await asAdmin()
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: 'decision-double',
        type: 'http',
        description: 'Doubles a value',
        parameters: { type: 'object', properties: {} },
        execute: { url: `${stub.baseUrl}/double`, method: 'POST' },
      });
    doubleToolId = tool.body.id;
    const playbook = await createPlaybook(definitionWith({ doubleToolId }));
    expect(playbook.status).toBe(201);
    playbookId = playbook.body.id;
    const expiring = await createPlaybook(
      definitionWith({ doubleToolId, expiresIn: 3600 })
    );
    expect(expiring.status).toBe(201);
    expiringPlaybookId = expiring.body.id;
  });

  afterAll(async () => {
    await stub.close();
  });

  describe('POST /api/v1/playbooks', () => {
    test('refuses a confirm node', async () => {
      const definition = definitionWith({ doubleToolId });
      definition.nodes[1].kind = 'confirm';

      const res = await createPlaybook(definition);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.message).toContain(
        'must be one of: collect, execute, decision, upstream'
      );
    });

    test('refuses expires_in on a node that is not a decision node', async () => {
      const definition = definitionWith({ doubleToolId });

      const res = await createPlaybook({
        nodes: [{ ...definition.nodes[0], expires_in: 3600 }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('refuses an expires_in out of range', async () => {
      const res = await createPlaybook(
        definitionWith({ doubleToolId, expiresIn: 5 })
      );

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('opening', () => {
    test('a node with an unset input opens no decision', async () => {
      const caseId = await newCase();

      expect(await nodeOf(caseId, 'approve')).toMatchObject({
        state: 'blocked',
        decision_id: null,
      });
    });

    test('complete inputs open a pending approval decision frozen on them', async () => {
      const caseId = await newCase();
      await writeAmount(caseId, 5);
      const id = await decisionOf(caseId);

      const res = await authenticatedTestClient(userToken).get(
        `/api/v1/decisions/${id}`
      );

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id,
        status: 'pending',
        answerer: { type: 'person' },
        questions: [{ type: 'approval', name: 'approval' }],
        input: { amount: 5 },
        expires_at: null,
        proposed_action: null,
        source: { type: 'playbook_case', id: caseId, node: 'approve' },
      });
      expect((await nodeOf(caseId, 'approve')).state).toBe('ready');
    });

    test('a node declaring expires_in opens a decision with a deadline', async () => {
      const caseId = await newCase(expiringPlaybookId);
      await writeAmount(caseId, 5);

      const res = await asAdmin().get(
        `/api/v1/decisions/${await decisionOf(caseId)}`
      );

      expect(res.body.expires_at).not.toBeNull();
    });

    test('an expired decision leaves the node waiting until its inputs change', async () => {
      const caseId = await newCase(expiringPlaybookId);
      await writeAmount(caseId, 5);
      const id = await decisionOf(caseId);

      await expireDueDecisions({ now: new Date(Date.now() + 7200 * 1000) });

      const read = await asAdmin().get(`/api/v1/decisions/${id}`);
      expect(read.body.status).toBe('expired');
      expect(await nodeOf(caseId, 'approve')).toMatchObject({
        state: 'ready',
        decision_id: null,
      });
      await writeAmount(caseId, 6);
      expect(await decisionOf(caseId)).not.toBe(id);
    });

    test('the pending decision is listed by its source type', async () => {
      const caseId = await newCase();
      await writeAmount(caseId, 5);
      const id = await decisionOf(caseId);

      const res = await authenticatedTestClient(userToken).get(
        `/api/v1/decisions?project_id=${projectId}&status=pending&source_type=playbook_case&limit=100`
      );

      expect(res.status).toBe(200);
      expect(
        res.body.data.map((decision: { id: string }) => {
          return decision.id;
        })
      ).toContain(id);
    });
  });

  describe('POST /api/v1/decisions/{decision_id}/answer', () => {
    test('an approval writes the confirmation, and the nodes reading it run', async () => {
      const caseId = await newCase();
      await writeAmount(caseId, 5);
      expect((await nodeOf(caseId, 'pricing')).blocked_by).toEqual(['approve']);

      const res = await answer({
        id: await decisionOf(caseId),
        approved: true,
      });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('completed');
      expect(await nodeOf(caseId, 'approve')).toMatchObject({
        state: 'done',
        decision_id: null,
        output: { value: { amount: 5 } },
      });
      expect((await nodeOf(caseId, 'pricing')).output!.value).toEqual({
        doubled: 10,
      });
      const entries = await authenticatedTestClient(userToken).get(
        `/api/v1/playbook-cases/${caseId}/entries?node_id=approve`
      );
      expect(entries.body.data[0]).toMatchObject({
        kind: 'confirmation',
        value: { amount: 5 },
        created_by_principal_type: 'user',
      });
    });

    test('a rejection holds the node and its readers until its inputs change', async () => {
      const caseId = await newCase();
      await writeAmount(caseId, 5);

      const rejected = await answer({
        id: await decisionOf(caseId),
        approved: false,
        reason: 'Not what was filed',
      });

      expect(rejected.status).toBe(200);
      expect(await nodeOf(caseId, 'approve')).toMatchObject({
        state: 'rejected',
        decision_id: null,
      });
      expect((await nodeOf(caseId, 'pricing')).state).toBe('blocked');
      const entries = await authenticatedTestClient(userToken).get(
        `/api/v1/playbook-cases/${caseId}/entries?node_id=approve`
      );
      expect(entries.body.data[0]).toMatchObject({
        kind: 'rejection',
        value: { reason: 'Not what was filed' },
      });

      await writeAmount(caseId, 6);
      expect((await nodeOf(caseId, 'approve')).state).toBe('ready');
      await decisionOf(caseId);
    });

    test('returns 400 for a rejection without a reason', async () => {
      const caseId = await newCase();
      await writeAmount(caseId, 5);

      const res = await answer({
        id: await decisionOf(caseId),
        approved: false,
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('returns 401 without a token', async () => {
      const caseId = await newCase();
      await writeAmount(caseId, 5);

      const res = await testClient
        .post(`/api/v1/decisions/${await decisionOf(caseId)}/answer`)
        .send(approvalAnswer({ approved: true }));

      expect(res.status).toBe(401);
    });

    test('returns 404 to a caller without permission', async () => {
      const caseId = await newCase();
      await writeAmount(caseId, 5);

      const res = await answer({
        id: await decisionOf(caseId),
        approved: true,
        token: noPermToken,
      });

      expect(res.status).toBe(404);
    });

    test("another work's builtin call answers it", async () => {
      const caseId = await newCase();
      await writeAmount(caseId, 5);
      const work = workClient(
        await workAuthorityOfToken({ token: adminToken, project: projectId })
      );

      const res = await work
        .post(`/api/v1/decisions/${await decisionOf(caseId)}/answer`)
        .send(approvalAnswer({ approved: false, reason: 'no' }));

      expect(res.status).toBe(200);
    });

    test('the work of its own case cannot answer it', async () => {
      const caseId = await newCase();
      await writeAmount(caseId, 5);
      const me =
        await authenticatedTestClient(adminToken).get('/api/v1/users/me');
      const work = workClient(
        workAuthorityOf({ project: projectId, user: me.body.id, work: caseId })
      );

      const res = await work
        .post(`/api/v1/decisions/${await decisionOf(caseId)}/answer`)
        .send(approvalAnswer({ approved: true }));

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('DECISION_SELF_ANSWER');
      expect((await nodeOf(caseId, 'approve')).state).toBe('ready');
    });
  });

  describe('answering is granted by what the decision holds', () => {
    const grantedOn = async (
      sourceType: string,
      denied?: { condition: Record<string, Record<string, string>> }
    ) => {
      seq += 1;
      const username = `pbdecider${seq}`;
      const user = await asAdmin()
        .post('/api/v1/users')
        .send({ username, password: `${username}pass` });
      const policy = await asAdmin()
        .post('/api/v1/policies')
        .send({
          document: {
            statement: [
              {
                effect: 'Allow',
                action: ['deciders:GetDecision'],
                resource: [`srn:project/${projectId}`],
              },
              {
                effect: 'Allow',
                action: ['deciders:AnswerDecision'],
                resource: [`srn:project/${projectId}`],
                condition: {
                  StringEquals: { 'deciders:SourceType': sourceType },
                },
              },
              ...(denied
                ? [
                    {
                      effect: 'Deny',
                      action: ['deciders:AnswerDecision'],
                      resource: [`srn:project/${projectId}`],
                      condition: denied.condition,
                    },
                  ]
                : []),
            ],
          },
        });
      expect(policy.status).toBe(201);
      await asAdmin()
        .put(`/api/v1/users/${user.body.id}/policies`)
        .send({ policy_ids: [policy.body.id] });
      return loginAs(username, `${username}pass`);
    };

    test('a grant on playbook_case answers it', async () => {
      const token = await grantedOn('playbook_case');
      const caseId = await newCase();
      await writeAmount(caseId, 5);

      const res = await answer({
        id: await decisionOf(caseId),
        approved: true,
        token,
      });

      expect(res.status).toBe(200);
      expect((await nodeOf(caseId, 'approve')).state).toBe('done');
    });

    test("a grant on another producer's decisions does not", async () => {
      const token = await grantedOn('task');
      const caseId = await newCase();
      await writeAmount(caseId, 5);

      const res = await answer({
        id: await decisionOf(caseId),
        approved: true,
        token,
      });

      expect(res.status).toBe(403);
    });

    test.each([
      ['its node', 'approve', 403],
      ['another node', 'sign', 200],
    ])('a Deny on %s answers %s with %d', async (_name, node, status) => {
      const token = await grantedOn('playbook_case', {
        condition: { StringEquals: { 'deciders:SourceNode': node } },
      });
      const caseId = await newCase();
      await writeAmount(caseId, 5);

      const res = await answer({
        id: await decisionOf(caseId),
        approved: true,
        token,
      });

      expect(res.status).toBe(status);
    });
  });

  describe('cancelling', () => {
    test('a changed input cancels the pending decision and opens one on the new inputs', async () => {
      const caseId = await newCase();
      await writeAmount(caseId, 5);
      const first = await decisionOf(caseId);
      const captured: NaturaliEngineEvent[] = [];
      const handler = (event: NaturaliEngineEvent) => {
        if (event.resourceId === first) captured.push(event);
      };
      eventBus.on('naturali-engine:event', handler);
      try {
        await writeAmount(caseId, 7);
      } finally {
        eventBus.off('naturali-engine:event', handler);
      }

      const old = await asAdmin().get(`/api/v1/decisions/${first}`);
      expect(old.body.status).toBe('cancelled');
      expect(
        captured.map((event) => {
          return event.type;
        })
      ).toEqual(['decisions.cancelled']);
      const second = await decisionOf(caseId);
      expect(second).not.toBe(first);
      const next = await asAdmin().get(`/api/v1/decisions/${second}`);
      expect(next.body).toMatchObject({
        status: 'pending',
        input: { amount: 7 },
      });
    });

    test('a cancelled decision takes no answer', async () => {
      const caseId = await newCase();
      await writeAmount(caseId, 5);
      const first = await decisionOf(caseId);
      await writeAmount(caseId, 7);

      const res = await answer({ id: first, approved: true });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('DECISION_NOT_PENDING');
      expect(res.body.error.meta.status).toBe('cancelled');
      expect((await nodeOf(caseId, 'approve')).state).toBe('ready');
    });

    test('a changed input after an approval stales it and opens a new decision', async () => {
      const caseId = await newCase();
      await writeAmount(caseId, 5);
      await answer({ id: await decisionOf(caseId), approved: true });

      await writeAmount(caseId, 7);

      expect((await nodeOf(caseId, 'approve')).state).toBe('stale');
      expect((await nodeOf(caseId, 'pricing')).blocked_by).toEqual(['approve']);
      await decisionOf(caseId);
    });

    test('deleting the case cancels its pending decision', async () => {
      const caseId = await newCase();
      await writeAmount(caseId, 5);
      const id = await decisionOf(caseId);

      const deleted = await asAdmin().delete(
        `/api/v1/playbook-cases/${caseId}`
      );

      expect(deleted.status).toBe(204);
      const read = await asAdmin().get(`/api/v1/decisions/${id}`);
      expect(read.body.status).toBe('cancelled');
    });
  });

  describe('POST /api/v1/playbook-cases/{case_id}/nodes/{node}/confirmation', () => {
    test('is not a route', async () => {
      const caseId = await newCase();

      const res = await asAdmin()
        .post(`/api/v1/playbook-cases/${caseId}/nodes/approve/confirmation`)
        .send({ decision: 'approve', expected_revisions: {} });

      expect(res.status).toBe(404);
    });
  });
});
