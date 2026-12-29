import {
  ACTOR_TOKEN_TEST_AUDIENCE,
  withActorTokens,
} from '../../fixtures/actorTokenEnv';
import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { approveDecision } from '../../fixtures/approvalDecisions';
import { ledgerClient } from '../../fixtures/ledgers';
import { pollFor } from '../../fixtures/poll';
import { proposeCalls } from '../../fixtures/scriptedModel';
import { authenticatedTestClient } from '../../testClient';

/**
 * A tool call that serves an actor counts toward that actor's quotas and its
 * credit, whichever path makes it. Every tool here costs 1 USD a call.
 */

type ToolEvent = {
  tool_id: string;
  actor_id: string | null;
  session_id: string | null;
  cost_usd: number | null;
};

type Tool = { id: string; name: string };

const resources = (turn: AgentToolTurn) => {
  const created = async (path: string, body: object): Promise<string> => {
    const res = await turn.api().post(`/api/v1/${path}`).send(body);
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const createActor = () => {
    return created('actors', {
      project_id: turn.projectId,
      name: turn.unique('actor'),
    });
  };

  const priced = async (toolId: string) => {
    const res = await turn
      .api()
      .put(`/api/v1/projects/${turn.projectId}/prices`)
      .send({
        prices: [
          {
            meter_type: 'tool_execution',
            resource: `srn:project/${turn.projectId}/tool/${toolId}`,
            component: 'call',
            unit: 'count',
            unit_price: 1,
            effective_from: '2026-01-01T00:00:00Z',
          },
        ],
      });
    expect(res.status).toBe(200);
  };

  const pricedTool = async (body: Record<string, unknown> = {}) => {
    const tool = await turn.createTool({ parameters: undefined, ...body });
    await priced(tool.id);
    return tool;
  };

  const call = (toolId: string, body: object = {}, token?: string) => {
    const client = token ? authenticatedTestClient(token) : turn.api();
    return client.post(`/api/v1/tools/${toolId}/call`).send(body);
  };

  const events = async (toolId: string): Promise<ToolEvent[]> => {
    const res = await turn
      .api()
      .get('/api/v1/usage/events')
      .query({ meter_type: 'tool_execution', tool_id: toolId });
    expect(res.status).toBe(200);
    return res.body.data;
  };

  const actorQuota = (actorId: string) => {
    return created('quotas', {
      project_id: turn.projectId,
      scope: 'actor',
      scope_ref: actorId,
      metric: 'cost_usd',
      window: 'calendar_month',
      limit: 1,
    });
  };

  const actorToken = async (body: Record<string, unknown>): Promise<string> => {
    const policy = await turn.createPolicy({
      statement: [{ effect: 'Allow', action: ['tools:*', 'agents:*'] }],
    });
    const res = await turn
      .api()
      .post('/api/v1/actor-tokens')
      .send({
        audience: ACTOR_TOKEN_TEST_AUDIENCE,
        policy_ids: [policy],
        ...body,
      });
    expect(res.status).toBe(201);
    return res.body.access_token;
  };

  const hits = (tool: Tool): number => {
    return turn.target.requestsAt(`/${tool.name}`).length;
  };

  return {
    created,
    createActor,
    pricedTool,
    call,
    events,
    actorQuota,
    actorToken,
    hits,
  };
};

const servedBy = (events: ToolEvent[]) => {
  return events.map((event) => {
    return event.actor_id;
  });
};

describe('POST /api/v1/tools/{tool_id}/call for an actor', () => {
  let turn: AgentToolTurn;
  let api: ReturnType<typeof resources>;

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'toolcallactor' });
    api = resources(turn);
  });

  afterAll(async () => {
    await turn.close();
  });

  test('a call naming actor_id is metered for that actor', async () => {
    const tool = await api.pricedTool();
    const actorId = await api.createActor();

    expect((await api.call(tool.id, { actor_id: actorId })).status).toBe(200);

    const [event] = await api.events(tool.id);
    expect(event).toMatchObject({ actor_id: actorId, cost_usd: 1 });
  });

  test('a call naming no actor is metered for none', async () => {
    const tool = await api.pricedTool();

    const res = await api.call(tool.id, {
      tool_context: { actor_id: await api.createActor() },
    });

    expect(res.status).toBe(200);
    expect(servedBy(await api.events(tool.id))).toEqual([null]);
  });

  test('an actor over its quota is refused before the call is sent', async () => {
    const tool = await api.pricedTool();
    const actorId = await api.createActor();
    const other = await api.createActor();
    const quota = await api.actorQuota(actorId);
    expect((await api.call(tool.id, { actor_id: actorId })).status).toBe(200);

    const refused = await api.call(tool.id, { actor_id: actorId });

    expect(refused.status).toBe(429);
    expect(refused.body.error).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      meta: { quota_id: quota },
    });
    expect(api.hits(tool)).toBe(1);
    expect((await api.call(tool.id, { actor_id: other })).status).toBe(200);
    expect((await api.call(tool.id)).status).toBe(200);
  });

  test("each step of a pipeline is metered for the call's actor", async () => {
    const stored = await api.pricedTool();
    const pipeline = await api.pricedTool({
      type: 'pipeline',
      execute: undefined,
      pipeline: { steps: [{ id: 'stored', tool_id: stored.id }] },
    });
    const actorId = await api.createActor();

    const res = await api.call(pipeline.id, { actor_id: actorId });

    expect(res.status).toBe(200);
    expect(servedBy(await api.events(stored.id))).toEqual([actorId]);
    expect(servedBy(await api.events(pipeline.id))).toEqual([actorId]);
  });

  test('a generation the called tool starts runs for the actor', async () => {
    const agentId = await turn.createAgent({});
    const tool = await api.pricedTool({
      type: 'builtin',
      execute: undefined,
      actions: ['create-agent-generation'],
    });
    const actorId = await api.createActor();

    const res = await api.call(tool.id, {
      actor_id: actorId,
      action: 'create-agent-generation',
      input: {
        agent_id: agentId,
        messages: [{ role: 'user', content: 'hello' }],
        wait: true,
      },
    });

    expect(res.status).toBe(200);
    const generations = await turn
      .api()
      .get('/api/v1/generations')
      .query({ agent_id: agentId });
    expect(generations.status).toBe(200);
    expect(generations.body.data).toEqual([
      expect.objectContaining({ actor_id: actorId }),
    ]);
  });

  test("a guardrail's context tool is metered for the call's actor", async () => {
    const context = await api.pricedTool();
    const guardrail = await turn.createGuardrail(
      { class: 'execute' },
      { context_tool_id: context.id }
    );
    const tool = await api.pricedTool({ guardrail_ids: [guardrail] });
    const actorId = await api.createActor();

    expect((await api.call(tool.id, { actor_id: actorId })).status).toBe(200);

    expect(servedBy(await api.events(context.id))).toEqual([actorId]);
  });

  test("an actor token's call is metered for its actor, or its group", async () => {
    await withActorTokens(async () => {
      const tool = await api.pricedTool();
      const actorId = await api.createActor();
      const group = await api.created('actor-groups', {
        project_id: turn.projectId,
        name: turn.unique('group'),
      });
      const joined = await turn
        .api()
        .put(`/api/v1/actor-groups/${group}/members/${actorId}`)
        .send({ role: 'member' });
      expect(joined.status).toBe(200);
      const quota = await api.created('quotas', {
        project_id: turn.projectId,
        scope: 'actor_group',
        scope_ref: group,
        metric: 'cost_usd',
        window: 'calendar_month',
        limit: 1,
      });
      const alone = await api.actorToken({ actor_id: actorId });
      const inGroup = await api.actorToken({
        actor_id: actorId,
        actor_group_id: group,
      });

      expect((await api.call(tool.id, {}, inGroup)).status).toBe(200);
      const refused = await api.call(tool.id, {}, inGroup);
      expect((await api.call(tool.id, {}, alone)).status).toBe(200);

      expect(refused.status).toBe(429);
      expect(refused.body.error.meta).toMatchObject({ quota_id: quota });
      expect(servedBy(await api.events(tool.id))).toEqual([actorId, actorId]);
    });
  });
});

describe('POST /api/v1/tools/{tool_id}/call serving one actor, naming another', () => {
  let turn: AgentToolTurn;
  let api: ReturnType<typeof resources>;

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'toolcallother' });
    api = resources(turn);
  });

  afterAll(async () => {
    await turn.close();
  });

  test("an actor token cannot spend another actor's credit", async () => {
    await withActorTokens(async () => {
      const tool = await api.pricedTool();
      const served = await api.createActor();
      const other = await api.createActor();
      const policy = await turn.createPolicy({
        statement: [
          { effect: 'Allow', action: ['tools:CallTool', 'actors:GetActor'] },
        ],
      });
      const token = await api.actorToken({
        actor_id: served,
        policy_ids: [policy],
      });

      const refused = await api.call(tool.id, { actor_id: other }, token);
      const own = await api.call(tool.id, { actor_id: served }, token);

      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatchObject({
        code: 'ACTOR_MISMATCH',
        meta: { actor_id: served },
      });
      expect(own.status).toBe(200);
      expect(api.hits(tool)).toBe(1);
      expect(servedBy(await api.events(tool.id))).toEqual([served]);
    });
  });
});

describe('a tool call of work that serves an actor', () => {
  let turn: AgentToolTurn;
  let api: ReturnType<typeof resources>;

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'toolworkactor' });
    api = resources(turn);
  });

  afterAll(async () => {
    await turn.close();
  });

  const gatedByContextTool = async () => {
    const context = await api.pricedTool();
    const guardrail = await turn.createGuardrail(
      { class: 'execute' },
      { context_tool_id: context.id }
    );
    const tool = await api.pricedTool({
      guardrail_ids: [guardrail],
      parameters: { type: 'object', properties: {} },
    });
    return { context, tool };
  };

  test("a tool node, and its guardrail's context tool, are metered for the run's actor", async () => {
    const { context, tool } = await gatedByContextTool();
    const orchestrationId = await api.created('orchestrations', {
      project_id: turn.projectId,
      name: turn.unique('orch'),
      nodes: [{ id: 'call', type: 'tool', tool_id: tool.id }],
      edges: [],
    });
    const actorId = await api.createActor();

    const run = await turn.api().post('/api/v1/orchestration-runs').send({
      orchestration_id: orchestrationId,
      actor_id: actorId,
      wait: true,
    });

    expect(run.status).toBe(201);
    expect(run.body.status).toBe('completed');
    expect(servedBy(await api.events(tool.id))).toEqual([actorId]);
    expect(servedBy(await api.events(context.id))).toEqual([actorId]);
  });

  const sessionTurn = async (args: { agentId: string; message: object }) => {
    const actorId = await api.createActor();
    const sessionId = await api.created('sessions', {
      agent_id: args.agentId,
      actor_id: actorId,
    });
    const message = await turn
      .api()
      .post(`/api/v1/sessions/${sessionId}/messages`)
      .send(args.message);
    expect(message.status).toBe(201);
    const res = await turn
      .api()
      .post(`/api/v1/sessions/${sessionId}/generate?wait=true`)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('completed');
    return { actorId, sessionId };
  };

  test("a session turn's guardrail context tool is metered for its actor", async () => {
    const { context, tool } = await gatedByContextTool();
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });

    const { actorId, sessionId } = await sessionTurn({
      agentId,
      message: {
        message: proposeCalls([{ name: tool.name, args: {} }]).content,
      },
    });

    expect(servedBy(await api.events(tool.id))).toEqual([actorId]);
    expect(await api.events(context.id)).toEqual([
      expect.objectContaining({ actor_id: actorId, session_id: sessionId }),
    ]);
  });
});

describe('an approved tool call', () => {
  let turn: AgentToolTurn;
  let api: ReturnType<typeof resources>;

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'toolapprovedactor' });
    api = resources(turn);
  });

  afterAll(async () => {
    await turn.close();
  });

  test('is metered for the actor whose turn proposed it, as its steps and their context tools are', async () => {
    const context = await api.pricedTool();
    const step = await api.pricedTool({
      guardrail_ids: [
        await turn.createGuardrail(
          { class: 'execute' },
          { context_tool_id: context.id }
        ),
      ],
    });
    const held = await api.pricedTool({
      type: 'pipeline',
      execute: undefined,
      parameters: { type: 'object', properties: {} },
      pipeline: { steps: [{ id: 'step', tool_id: step.id }] },
      guardrail_ids: [
        await turn.createGuardrail({ class: 'require_decision' }),
      ],
    });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: held.id }],
    });
    const actorId = await api.createActor();
    const sessionId = await api.created('sessions', {
      agent_id: agentId,
      actor_id: actorId,
    });
    await turn
      .api()
      .post(`/api/v1/sessions/${sessionId}/messages`)
      .send({
        message: proposeCalls([{ name: held.name, args: {} }]).content,
      });
    const proposed = await turn
      .api()
      .post(`/api/v1/sessions/${sessionId}/generate?wait=true`)
      .send({});
    expect(proposed.status).toBe(200);
    const [{ decision_id: decisionId }] = JSON.parse(proposed.body.content);
    const answered = await approveDecision({
      token: turn.adminToken,
      id: decisionId,
      tool_context: { actor_id: await api.createActor() },
    });
    expect(answered.status).toBe(200);

    const metered = await pollFor({
      read: () => {
        return api.events(held.id);
      },
      pick: (events) => {
        return events.length > 0 ? events : undefined;
      },
    });

    expect(servedBy(metered)).toEqual([actorId]);
    expect(servedBy(await api.events(step.id))).toEqual([actorId]);
    expect(servedBy(await api.events(context.id))).toEqual([actorId]);
  });
});

describe('a tool_output message of a turn that serves an actor', () => {
  let turn: AgentToolTurn;
  let api: ReturnType<typeof resources>;

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'tooloutputactor' });
    api = resources(turn);
  });

  afterAll(async () => {
    await turn.close();
  });

  test('its call is metered for the actor', async () => {
    await withActorTokens(async () => {
      const tool = await api.pricedTool();
      const agentId = await turn.createAgent({
        tool_bindings: [{ tool_id: tool.id }],
      });
      const actorId = await api.createActor();
      const token = await api.actorToken({ actor_id: actorId });

      const res = await authenticatedTestClient(token)
        .post(`/api/v1/agents/${agentId}/generate?wait=true`)
        .send({
          messages: [
            {
              role: 'user',
              content: { type: 'tool_output', tool_id: tool.id, input: {} },
            },
          ],
        });

      expect(res.body).toMatchObject({ status: 'completed' });
      expect(servedBy(await api.events(tool.id))).toEqual([actorId]);
    });
  });
});

describe('a tool call for an actor under an actor spend binding', () => {
  let turn: AgentToolTurn;
  let api: ReturnType<typeof resources>;
  let ledgerId: string;
  let ledgers: ReturnType<typeof ledgerClient>;

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'toolcallcredit' });
    api = resources(turn);
    ledgers = ledgerClient({
      token: turn.adminToken,
      projectId: turn.projectId,
    });
    const ledger = await ledgers.createLedger({ unit: 'credits', scale: 2 });
    ledgerId = ledger.id;
    await ledgers.account(ledgerId, 'source', { min_balance: null });
    await ledgers.account(ledgerId, 'revenue', { min_balance: null });
    await api.created('actor-spend-bindings', {
      project_id: turn.projectId,
      payer: { ledger_id: ledgerId },
      to: 'revenue',
      units_per_usd: '1000',
    });
  });

  afterAll(async () => {
    await turn.close();
  });

  const fundedActor = async (funds: string) => {
    const actorId = await api.createActor();
    await ledgers.account(ledgerId, `actor:${actorId}`);
    const res = await ledgers.transfer(ledgerId, {
      from: 'source',
      to: `actor:${actorId}`,
      amount: funds,
    });
    expect(res.status).toBe(201);
    return actorId;
  };

  const expectUnpayable = (
    res: { status: number; body: { error: object } },
    actorId: string
  ) => {
    expect(res.status).toBe(402);
    expect(res.body.error).toMatchObject({
      code: 'ACTOR_SPEND_UNPAYABLE',
      meta: { actor_id: actorId },
    });
  };

  test('the call is charged to the actor, then refused once it cannot pay', async () => {
    const tool = await api.pricedTool();
    const actorId = await fundedActor('1000.00');

    expect((await api.call(tool.id, { actor_id: actorId })).status).toBe(200);
    const account = await ledgers.getAccount(ledgerId, `actor:${actorId}`);
    const refused = await api.call(tool.id, { actor_id: actorId });

    expect(account.body.balance).toBe('0.00');
    expectUnpayable(refused, actorId);
    expect(api.hits(tool)).toBe(1);
  });

  test('a call naming no actor is neither charged nor refused', async () => {
    const tool = await api.pricedTool();
    const before = await ledgers.getAccount(ledgerId, 'revenue');

    expect((await api.call(tool.id)).status).toBe(200);

    const after = await ledgers.getAccount(ledgerId, 'revenue');
    expect(after.body.balance).toBe(before.body.balance);
  });

  test("a context tool the actor cannot pay for refuses the call as the call's own refusal", async () => {
    const contexts = [await api.pricedTool(), await api.pricedTool()];
    const guardrails = [];
    for (const context of contexts) {
      guardrails.push(
        await turn.createGuardrail(
          { class: 'execute' },
          { context_tool_id: context.id }
        )
      );
    }
    const tool = await api.pricedTool({ guardrail_ids: guardrails });
    const actorId = await fundedActor('1000.00');

    const res = await api.call(tool.id, { actor_id: actorId });

    expectUnpayable(res, actorId);
    expect(contexts.map(api.hits)).toEqual([1, 0]);
    expect(api.hits(tool)).toBe(0);
  });
});
