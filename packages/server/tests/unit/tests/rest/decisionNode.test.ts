import { db } from 'src/db';

import {
  approvalAnswer,
  expireDueDecisions,
} from '../../fixtures/approvalDecisions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { pollUntil } from '../../fixtures/poll';
import {
  startStubChatProvider,
  type StubChatProvider,
  stubCompletion,
} from '../../fixtures/stubChatProvider';
import { authenticatedTestClient, testClient } from '../../testClient';

// A `decision` node opens a decision; a machine's settled answer continues the
// run, and a person's answer or the expiry resumes the parked run down the
// matching edge — driven through the real REST entry points.

const SHIPPING = {
  type: 'value',
  name: 'shipping',
  instructions: 'Where does this order ship?',
  schema: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
};

const RECORD = (name: string) => {
  return {
    id: name,
    type: 'transform',
    expression: `${name}!`,
    state_mapping: { 'state.result': { var: 'output.result' } },
  };
};

const TERMINAL = ['completed', 'failed', 'cancelled', 'expired'];

describe('Decision node', () => {
  let chat: StubChatProvider;
  let modelAnswer: unknown = { shipping: { city: 'Lisbon' } };
  let adminToken: string;
  let userToken: string;
  let noPermToken: string;
  let projectId: string;
  let refundToolId: string;
  let agentId: string;
  let seq = 0;

  const unique = (base: string): string => {
    seq += 1;
    return `${base}-${seq}`;
  };

  const createOrchestration = async (body: Record<string, unknown>) => {
    return authenticatedTestClient(userToken)
      .post('/api/v1/orchestrations')
      .send({ project_id: projectId, name: unique('decision-graph'), ...body });
  };

  const created = async (body: Record<string, unknown>): Promise<string> => {
    const res = await createOrchestration(body);
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const run = async (orchestrationId: string, input: object = {}) => {
    const res = await authenticatedTestClient(userToken)
      .post('/api/v1/orchestration-runs')
      .send({ wait: true, orchestration_id: orchestrationId, input });
    expect(res.status).toBe(201);
    return res.body;
  };

  const parked = async (orchestrationId: string, input: object = {}) => {
    const body = await run(orchestrationId, input);
    expect(body.status).toBe('awaiting_input');
    expect(body.required_action.type).toBe('decision');
    expect(body.required_action.decision_id).toMatch(/^dec_/);
    return {
      runId: body.id as string,
      decisionId: body.required_action.decision_id as string,
      body,
    };
  };

  const getRun = async (runId: string) => {
    const res = await authenticatedTestClient(userToken).get(
      `/api/v1/orchestration-runs/${runId}`
    );
    expect(res.status).toBe(200);
    return res.body;
  };

  const answer = (decisionId: string, body: object, token = userToken) => {
    return authenticatedTestClient(token)
      .post(`/api/v1/decisions/${decisionId}/answer`)
      .send(body);
  };

  // The expiry sweep resumes the run detached, through a transient `running`.
  const settled = (runId: string) => {
    return pollUntil({
      read: () => {
        return getRun(runId);
      },
      done: (body) => {
        return TERMINAL.includes(body.status);
      },
    });
  };

  const expire = async (decisionId: string) => {
    await db.Decision.update(
      { expiresAt: new Date(Date.now() - 1000) },
      { where: { publicId: decisionId } }
    );
    expect(await expireDueDecisions()).toBeGreaterThanOrEqual(1);
  };

  beforeAll(async () => {
    chat = await startStubChatProvider({
      reply: (request) => {
        return stubCompletion({
          model: request.model,
          content: JSON.stringify(modelAnswer),
        });
      },
    });
    const setup = await setupProjectWithUsers({
      prefix: 'decnode',
      policyActions: [
        'agents:CreateAgentGeneration',
        'tools:CallTool',
        'deciders:CreateDecider',
        'deciders:CreateDecision',
        'orchestrations:CreateOrchestration',
        'orchestrations:StartRun',
        'orchestrations:GetRun',
        'orchestrations:PauseRun',
        'orchestrations:ResumeRun',
        'deciders:ListDecisions',
        'deciders:GetDecision',
        'deciders:AnswerDecision',
      ],
      createNoPermUser: true,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    noPermToken = setup.noPermToken!;
    projectId = setup.projectId;

    const tool = await authenticatedTestClient(adminToken)
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: 'issueRefund',
        type: 'http',
        execute: { url: 'https://example.com/refunds', method: 'POST' },
      });
    refundToolId = tool.body.id as string;
    const provider = await authenticatedTestClient(adminToken)
      .post('/api/v1/ai-providers')
      .send({
        project_id: projectId,
        name: unique('provider'),
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: chat.baseUrl,
      });
    const agent = await authenticatedTestClient(adminToken)
      .post('/api/v1/agents')
      .send({
        project_id: projectId,
        ai_provider_id: provider.body.id,
        name: unique('judge'),
        instructions: 'You read orders.',
      });
    agentId = agent.body.id as string;
  });

  afterAll(async () => {
    await chat.close();
  });

  describe('POST /api/v1/orchestrations', () => {
    test.each([
      ['a human node', { id: 'n', type: 'human' }],
      ['an approval node', { id: 'n', type: 'approval' }],
    ])('%s is refused with 400', async (_label, node) => {
      const res = await createOrchestration({ nodes: [node], edges: [] });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ORCHESTRATION_VALIDATION_FAILED');
      expect(JSON.stringify(res.body.error.meta.problems)).toContain(
        'REFUSED_NODE_TYPE'
      );
    });

    test.each([
      ['no decision', {}],
      [
        'two decisions',
        {
          decider_id: 'dcd_x',
          questions: [SHIPPING],
          answerer: { type: 'person' },
        },
      ],
      ['questions without an answerer', { questions: [SHIPPING] }],
      [
        'an answerer without questions',
        { decider_id: 'dcd_x', answerer: { type: 'person' } },
      ],
      [
        'two questions of one name',
        { questions: [SHIPPING, SHIPPING], answerer: { type: 'person' } },
      ],
      [
        'expires_in beside an agent answerer',
        {
          questions: [SHIPPING],
          answerer: { type: 'agent', id: 'agt_x' },
          expires_in: 3600,
        },
      ],
      [
        'reasoning without proposed_action',
        {
          questions: [SHIPPING],
          answerer: { type: 'person' },
          reasoning: 'why',
        },
      ],
      [
        'an expires_in under a minute',
        { proposed_action: { tool_id: 'x' }, expires_in: 5 },
      ],
    ])(
      'a decision node with %s is refused with 400',
      async (_label, fields) => {
        const res = await createOrchestration({
          nodes: [{ id: 'ask', type: 'decision', ...fields }],
          edges: [],
        });

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('ORCHESTRATION_VALIDATION_FAILED');
      }
    );

    test('a decision node reads back as written', async () => {
      const node = {
        id: 'ask',
        type: 'decision',
        questions: [SHIPPING],
        answerer: { type: 'person' },
        input: { order: { var: 'input.order' } },
        expires_in: 86400,
      };

      const res = await createOrchestration({ nodes: [node], edges: [] });

      expect(res.status).toBe(201);
      expect(res.body.nodes).toEqual([node]);
    });
  });

  describe('a value question answered by a person', () => {
    let orchestrationId: string;

    beforeAll(async () => {
      orchestrationId = await created({
        nodes: [
          {
            id: 'ask_owner',
            type: 'decision',
            questions: [SHIPPING],
            answerer: { type: 'person' },
            input: { order: { var: 'input.order' } },
            expires_in: 86400,
          },
          {
            id: 'ship',
            type: 'transform',
            expression: { var: 'nodes.ask_owner.shipping.value.city' },
            state_mapping: { 'state.city': { var: 'output.result' } },
          },
        ],
        edges: [{ from: 'ask_owner', to: 'ship' }],
      });
    });

    test('parks the run on a pending decision whose source is the run', async () => {
      const { runId, decisionId, body } = await parked(orchestrationId, {
        order: 1042,
      });

      expect(body.required_action.node_id).toBe('ask_owner');
      expect(body.required_action.expires_at).toEqual(expect.any(String));
      const decision = await authenticatedTestClient(userToken).get(
        `/api/v1/decisions/${decisionId}`
      );
      expect(decision.body.status).toBe('pending');
      expect(decision.body.input).toEqual({ order: 1042 });
      expect(decision.body.source).toEqual({
        type: 'orchestration_run',
        id: runId,
        node: 'ask_owner',
        resource: `srn:project/${projectId}/orchestration/${orchestrationId}/orchestration_run/${runId}`,
      });
      const pending = await authenticatedTestClient(userToken).get(
        `/api/v1/decisions?project_id=${projectId}&status=pending&source_type=orchestration_run`
      );
      expect(
        pending.body.data.map((item: { id: string }) => {
          return item.id;
        })
      ).toContain(decisionId);
    });

    test('a valid answer resumes the run, the node output being answers_by_name', async () => {
      const { runId, decisionId } = await parked(orchestrationId);

      const res = await answer(decisionId, {
        answers: [{ name: 'shipping', value: { city: 'Porto' } }],
      });

      expect(res.status).toBe(200);
      const body = await getRun(runId);
      expect(body.status).toBe('completed');
      expect(body.state.city).toBe('Porto');
      expect(body.state.nodes.ask_owner).toEqual({
        shipping: { type: 'value', name: 'shipping', value: { city: 'Porto' } },
      });
    });

    test('a value the schema refuses is 400 and the run stays parked', async () => {
      const { runId, decisionId } = await parked(orchestrationId);

      const res = await answer(decisionId, {
        answers: [{ name: 'shipping', value: { zip: '4000' } }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect((await getRun(runId)).status).toBe('awaiting_input');
    });

    test('an expiry no edge handles fails the run with ORCHESTRATION_DECISION_EXPIRED', async () => {
      const { runId, decisionId } = await parked(orchestrationId);

      await expire(decisionId);

      const body = await settled(runId);
      expect(body.status).toBe('failed');
      expect(body.error.code).toBe('ORCHESTRATION_DECISION_EXPIRED');
      expect(body.error.meta).toMatchObject({
        decision_id: decisionId,
        node_id: 'ask_owner',
      });
    });

    test('an expired edge routes the expiry, and the unlabeled edge does not follow', async () => {
      const id = await created({
        nodes: [
          {
            id: 'ask',
            type: 'decision',
            questions: [SHIPPING],
            answerer: { type: 'person' },
          },
          RECORD('done'),
          RECORD('stale'),
        ],
        edges: [
          { from: 'ask', to: 'done' },
          { from: 'ask', to: 'stale', condition: 'expired' },
        ],
      });
      const { runId, decisionId } = await parked(id);

      await expire(decisionId);

      const body = await settled(runId);
      expect(body.status).toBe('completed');
      expect(body.state.result).toBe('stale!');
    });

    test('unauthenticated answer returns 401', async () => {
      const { decisionId } = await parked(orchestrationId);

      const res = await testClient
        .post(`/api/v1/decisions/${decisionId}/answer`)
        .send({ answers: [{ name: 'shipping', value: { city: 'Porto' } }] });

      expect(res.status).toBe(401);
    });

    test('a user without deciders:AnswerDecision cannot answer, and the run stays parked', async () => {
      const { runId, decisionId } = await parked(orchestrationId);

      const res = await answer(
        decisionId,
        { answers: [{ name: 'shipping', value: { city: 'Porto' } }] },
        noPermToken
      );

      expect(res.status).toBe(404);
      expect((await getRun(runId)).status).toBe('awaiting_input');
    });
  });

  describe('a machine answerer', () => {
    test('an agent settles the decision and the run continues in the same execution', async () => {
      modelAnswer = { shipping: { city: 'Lisbon' } };
      const id = await created({
        nodes: [
          {
            id: 'ask',
            type: 'decision',
            questions: [SHIPPING],
            answerer: { type: 'agent', id: agentId },
            input: 'Order 1042 to Lisbon',
          },
          {
            id: 'ship',
            type: 'transform',
            expression: { var: 'nodes.ask.shipping.value.city' },
            state_mapping: { 'state.city': { var: 'output.result' } },
          },
        ],
        edges: [{ from: 'ask', to: 'ship' }],
      });

      const body = await run(id);

      expect(body.status).toBe('completed');
      expect(body.state.city).toBe('Lisbon');
    });

    test('a failed decision fails the node', async () => {
      modelAnswer = { shipping: { town: 'Lisbon' } };
      const id = await created({
        nodes: [
          {
            id: 'ask',
            type: 'decision',
            questions: [SHIPPING],
            answerer: { type: 'agent', id: agentId },
          },
        ],
        edges: [],
      });

      const body = await run(id);

      expect(body.status).toBe('failed');
      expect(body.error.code).toBe('DECISION_ANSWER_INVALID');
    });

    test('a decider with a person answerer parks the run on its decision', async () => {
      const decider = await authenticatedTestClient(userToken)
        .post('/api/v1/deciders')
        .send({
          project_id: projectId,
          name: unique('shipping'),
          answerer: { type: 'person' },
          questions: [SHIPPING],
        });
      expect(decider.status).toBe(201);
      const id = await created({
        nodes: [{ id: 'ask', type: 'decision', decider_id: decider.body.id }],
        edges: [],
      });

      const { decisionId } = await parked(id);

      const decision = await authenticatedTestClient(userToken).get(
        `/api/v1/decisions/${decisionId}`
      );
      expect(decision.body.decider_id).toBe(decider.body.id);
    });
  });

  describe('a proposed action', () => {
    let orchestrationId: string;

    beforeAll(async () => {
      orchestrationId = await created({
        nodes: [
          {
            id: 'review',
            type: 'decision',
            proposed_action: {
              tool_id: refundToolId,
              arguments: { amount: { var: 'input.amount' } },
            },
            reasoning: 'Refund exceeds the auto-approve threshold.',
            expires_in: 3600,
          },
          RECORD('done'),
          RECORD('nope'),
          RECORD('stale'),
        ],
        edges: [
          { from: 'review', to: 'done', condition: 'approved' },
          { from: 'review', to: 'nope', condition: 'rejected' },
          { from: 'review', to: 'stale', condition: 'expired' },
        ],
      });
    });

    test('parks the run on an approval decision holding the frozen proposal', async () => {
      const { runId, decisionId } = await parked(orchestrationId, {
        amount: 800,
      });

      const decision = await authenticatedTestClient(userToken).get(
        `/api/v1/decisions/${decisionId}`
      );
      expect(decision.body.questions[0].type).toBe('approval');
      expect(decision.body.source).toEqual({
        type: 'orchestration_run',
        id: runId,
        node: 'review',
        resource: `srn:project/${projectId}/orchestration/${orchestrationId}/orchestration_run/${runId}`,
      });
      expect(decision.body.proposed_action).toEqual({
        tool_id: refundToolId,
        arguments: { amount: 800 },
      });
      expect(decision.body.reasoning).toBe(
        'Refund exceeds the auto-approve threshold.'
      );
    });

    test.each([
      [true, 'done!'],
      [false, 'nope!'],
    ])('approved %s follows its edge', async (approved, result) => {
      const { runId, decisionId } = await parked(orchestrationId, {
        amount: 800,
      });

      const res = await answer(
        decisionId,
        approvalAnswer({ approved, reason: approved ? undefined : 'No' })
      );

      expect(res.status).toBe(200);
      const body = await getRun(runId);
      expect(body.status).toBe('completed');
      expect(body.state.result).toBe(result);
      expect(body.state.nodes.review.approval.approved).toBe(approved);
    });

    test('expiry follows the expired edge', async () => {
      const { runId, decisionId } = await parked(orchestrationId, {
        amount: 800,
      });

      await expire(decisionId);

      const body = await settled(runId);
      expect(body.status).toBe('completed');
      expect(body.state.result).toBe('stale!');
    });

    describe('with only an unlabeled edge', () => {
      let approvedOnlyId: string;

      beforeAll(async () => {
        approvedOnlyId = await created({
          nodes: [
            {
              id: 'review',
              type: 'decision',
              proposed_action: { tool_id: refundToolId },
            },
            RECORD('done'),
          ],
          edges: [{ from: 'review', to: 'done' }],
        });
      });

      test('a rejection fails the run with ORCHESTRATION_DECISION_REJECTED', async () => {
        const { runId, decisionId } = await parked(approvedOnlyId);

        await answer(
          decisionId,
          approvalAnswer({ approved: false, reason: 'Over budget' })
        );

        const body = await getRun(runId);
        expect(body.status).toBe('failed');
        expect(body.error.code).toBe('ORCHESTRATION_DECISION_REJECTED');
        expect(body.error.meta).toMatchObject({
          decision_id: decisionId,
          node_id: 'review',
        });
      });

      test('an expiry fails the run with ORCHESTRATION_DECISION_EXPIRED', async () => {
        const { runId, decisionId } = await parked(approvedOnlyId);

        await expire(decisionId);

        const body = await settled(runId);
        expect(body.status).toBe('failed');
        expect(body.error.code).toBe('ORCHESTRATION_DECISION_EXPIRED');
      });

      test('an approval follows the unlabeled edge', async () => {
        const { runId, decisionId } = await parked(approvedOnlyId);

        await answer(decisionId, approvalAnswer({ approved: true }));

        const body = await getRun(runId);
        expect(body.status).toBe('completed');
        expect(body.state.result).toBe('done!');
      });
    });

    test('instructions set the approval question, and the window defaults to a day', async () => {
      const id = await created({
        nodes: [
          {
            id: 'review',
            type: 'decision',
            proposed_action: { tool_id: refundToolId },
            instructions: 'Please review the refund.',
            evidence: 'not-an-object',
            predicted_impact: 42,
          },
        ],
        edges: [],
      });
      const { decisionId } = await parked(id);

      const decision = await authenticatedTestClient(userToken).get(
        `/api/v1/decisions/${decisionId}`
      );
      expect(decision.body.questions[0].instructions).toBe(
        'Please review the refund.'
      );
      expect(decision.body.proposed_action.arguments).toEqual({});
      expect(decision.body.evidence).toBeNull();
      expect(decision.body.reasoning).toBeNull();
      expect(decision.body.predicted_impact).toBe('42');
      const window =
        new Date(decision.body.expires_at).getTime() -
        new Date(decision.body.created_at).getTime();
      expect(Math.round(window / 1000)).toBe(86400);
    });
  });

  describe('a paused run', () => {
    test('keeps the answer and continues from it when resumed', async () => {
      const id = await created({
        nodes: [
          {
            id: 'ask',
            type: 'decision',
            questions: [SHIPPING],
            answerer: { type: 'person' },
          },
          {
            id: 'ship',
            type: 'transform',
            expression: { var: 'nodes.ask.shipping.value.city' },
            state_mapping: { 'state.city': { var: 'output.result' } },
          },
        ],
        edges: [{ from: 'ask', to: 'ship' }],
      });
      const { runId, decisionId } = await parked(id);
      const pause = await authenticatedTestClient(userToken)
        .post(`/api/v1/orchestration-runs/${runId}/pause`)
        .send({});
      expect(pause.status).toBe(200);

      const res = await answer(decisionId, {
        answers: [{ name: 'shipping', value: { city: 'Braga' } }],
      });
      expect(res.status).toBe(200);
      expect((await getRun(runId)).status).toBe('awaiting_input');

      const resumed = await authenticatedTestClient(userToken)
        .post(`/api/v1/orchestration-runs/${runId}/resume`)
        .send({});
      expect(resumed.status).toBe(200);
      expect(resumed.body.status).toBe('completed');
      expect(resumed.body.state.city).toBe('Braga');
      expect(await db.Decision.count({ where: { sourceId: runId } })).toBe(1);
    });

    test('resumed before the answer, it stays parked on the same decision', async () => {
      const id = await created({
        nodes: [
          {
            id: 'ask',
            type: 'decision',
            questions: [SHIPPING],
            answerer: { type: 'person' },
          },
        ],
        edges: [],
      });
      const { runId, decisionId } = await parked(id);
      await authenticatedTestClient(userToken)
        .post(`/api/v1/orchestration-runs/${runId}/pause`)
        .send({});

      const resumed = await authenticatedTestClient(userToken)
        .post(`/api/v1/orchestration-runs/${runId}/resume`)
        .send({});

      expect(resumed.status).toBe(200);
      expect(resumed.body.status).toBe('awaiting_input');
      expect(resumed.body.required_action.decision_id).toBe(decisionId);
      expect(resumed.body.pause_requested_at).toBeNull();
    });
  });
});
