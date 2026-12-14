import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { createScopedPrincipal } from '../../fixtures/bootstrap';
import {
  startStubChatProvider,
  type StubChatProvider,
  stubCompletion,
} from '../../fixtures/stubChatProvider';
import { authenticatedTestClient, testClient } from '../../testClient';

// An agent decider's approval runs the held call with the arguments it settled
// on: its edit when it gives one, else the proposal. Its edit is held to the
// tool's parameters as a person's is, and a refused edit never runs.

const ORDER_SCHEMA = {
  type: 'object',
  properties: { order_id: { type: 'string' }, amount: { type: 'number' } },
  required: ['order_id', 'amount'],
};

const PROPOSED = { order_id: 'ord_1', amount: 7 };

describe('POST /api/v1/agents/:agent_id/generate — agent decider edits', () => {
  let turn: AgentToolTurn;
  let judge: StubChatProvider;
  let modelAnswer: unknown = {};
  let policyId: string;
  let judgeProviderId: string;

  beforeAll(async () => {
    judge = await startStubChatProvider({
      reply: (request) => {
        return stubCompletion({
          model: request.model,
          content: JSON.stringify({ approval: modelAnswer }),
        });
      },
    });
    turn = await startAgentToolTurn({ prefix: 'agentdecideredit' });
    policyId = await turn.createPolicy({
      statement: [{ effect: 'Allow', action: ['*'] }],
    });
    const provider = await turn
      .api()
      .post('/api/v1/ai-providers')
      .send({
        project_id: turn.projectId,
        name: turn.unique('judge-provider'),
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: judge.baseUrl,
      });
    expect(provider.status).toBe(201);
    judgeProviderId = provider.body.id;
  });

  beforeEach(() => {
    turn.target.reset();
  });

  afterAll(async () => {
    await turn.close();
    await judge.close();
  });

  /** A tool whose held calls an agent decider approves, bound to an agent. */
  const gatedByAgent = async () => {
    const judgeAgentId = await turn.createAgent({
      ai_provider_id: judgeProviderId,
      instructions: 'You approve refunds.',
    });
    const decider = await turn
      .api()
      .post('/api/v1/deciders')
      .send({
        project_id: turn.projectId,
        policy_ids: [policyId],
        name: turn.unique('approver'),
        answerer: { type: 'agent', id: judgeAgentId },
        questions: [
          { type: 'approval', name: 'approval', instructions: 'Run it?' },
        ],
      });
    expect(decider.status).toBe(201);
    const guardrailId = await turn.createGuardrail(
      { class: 'require_decision' },
      { decider_id: decider.body.id }
    );
    const tool = await turn.createTool({
      parameters: ORDER_SCHEMA,
      guardrail_ids: [guardrailId],
    });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });
    return { ...tool, agentId };
  };

  test('an approval with an edit runs the edited call', async () => {
    modelAnswer = {
      approved: true,
      arguments: { order_id: 'ord_1', amount: 5 },
    };
    const tool = await gatedByAgent();

    const { results } = await turn.generate({
      agentId: tool.agentId,
      calls: [{ name: tool.name, args: PROPOSED }],
    });

    expect(results).toEqual([{ ok: true }]);
    expect(turn.target.bodiesAt(`/${tool.name}`)).toEqual([
      { order_id: 'ord_1', amount: 5 },
    ]);
  });

  test.each([
    ['empty arguments', { approved: true, arguments: {} }],
    ['no arguments', { approved: true }],
  ])('an approval with %s runs the proposed call', async (_label, answer) => {
    modelAnswer = answer;
    const tool = await gatedByAgent();

    const { results } = await turn.generate({
      agentId: tool.agentId,
      calls: [{ name: tool.name, args: PROPOSED }],
    });

    expect(results).toEqual([{ ok: true }]);
    expect(turn.target.bodiesAt(`/${tool.name}`)).toEqual([PROPOSED]);
  });

  test('an edit the tool refuses fails the decision and never runs', async () => {
    modelAnswer = { approved: true, arguments: { order_id: 'ord_1' } };
    const tool = await gatedByAgent();

    const { results } = await turn.generate({
      agentId: tool.agentId,
      calls: [{ name: tool.name, args: PROPOSED }],
    });

    expect(results).toEqual([expect.objectContaining({ status: 'rejected' })]);
    expect(turn.target.bodiesAt(`/${tool.name}`)).toHaveLength(0);
    const decision = await turn
      .api()
      .get(`/api/v1/decisions/${String(results[0].decision_id)}`);
    expect(decision.status).toBe(200);
    expect(decision.body).toMatchObject({
      status: 'failed',
      error: { code: 'DECISION_INVALID_EDIT' },
    });
  });

  test('unauthenticated is 401', async () => {
    const tool = await gatedByAgent();

    const res = await testClient
      .post(`/api/v1/agents/${tool.agentId}/generate?wait=true`)
      .send({ messages: [{ role: 'user', content: 'hi' }] });

    expect(res.status).toBe(401);
    expect(turn.target.bodiesAt(`/${tool.name}`)).toHaveLength(0);
  });

  test('a caller without the permission is 403', async () => {
    const tool = await gatedByAgent();
    const token = await createScopedPrincipal({
      adminToken: turn.adminToken,
      projectId: turn.projectId,
      username: turn.unique('agentdecideredit-reader'),
      actions: ['agents:GetAgent'],
    });

    const res = await authenticatedTestClient(token)
      .post(`/api/v1/agents/${tool.agentId}/generate?wait=true`)
      .send({ messages: [{ role: 'user', content: 'hi' }] });

    expect(res.status).toBe(403);
    expect(turn.target.bodiesAt(`/${tool.name}`)).toHaveLength(0);
  });
});
