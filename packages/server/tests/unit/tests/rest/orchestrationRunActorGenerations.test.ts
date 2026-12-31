import crypto from 'node:crypto';

import { db } from 'src/db';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { answerWith, proposeCalls } from '../../fixtures/scriptedModel';

const HELLO = [{ role: 'user', content: '{"reply":"hi"}' }];

/**
 * The generations of a run a project credential starts with `actor_id`: its
 * nodes' and the agents they delegate to run for that actor.
 */
describe('Generations of a run started for an actor', () => {
  let turn: AgentToolTurn;
  let parentAgentId: string;
  let askChild: string;
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;

  const createActor = async (): Promise<string> => {
    const res = await turn
      .api()
      .post('/api/v1/actors')
      .send({ project_id: turn.projectId, name: turn.unique('actor') });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const orchestrationOf = async (prompt: string): Promise<string> => {
    const res = await turn
      .api()
      .post('/api/v1/orchestrations')
      .send({
        project_id: turn.projectId,
        name: turn.unique('orch'),
        nodes: [{ id: 'ask', type: 'agent', agent_id: parentAgentId, prompt }],
        edges: [],
      });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const run = (body: Record<string, unknown>) => {
    return turn
      .api()
      .post('/api/v1/orchestration-runs')
      .send({ wait: true, ...body });
  };

  /** Each generation of the run's trace tree: its node and its actor. */
  const generationsOfRun = async (runId: string) => {
    const row = await db.OrchestrationRun.findOne({
      where: { publicId: runId },
    });
    expect(row).not.toBeNull();
    const roots = await db.Generation.findAll({
      where: { orchestrationRunId: runId },
      include: [{ model: db.Trace, as: 'trace' }],
    });
    const traceIds = roots.map((generation) => {
      return generation.traceId;
    });
    const nested = await db.Trace.findAll({
      where: { rootTraceId: traceIds },
    });
    const all = await db.Generation.findAll({
      where: {
        traceId: [
          ...traceIds,
          ...nested.map((trace) => {
            return trace.id;
          }),
        ],
      },
      include: [{ model: db.Actor, as: 'startedByActor' }],
      order: [['id', 'ASC']],
    });
    return all.map((generation) => {
      return {
        nodeId: generation.nodeId ?? null,
        actorId: generation.startedByActor?.publicId ?? null,
      };
    });
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    turn = await startAgentToolTurn({ prefix: 'runactorgen' });
    const childAgentId = await turn.createAgent({});
    const ask = await turn.createTool({
      type: 'builtin',
      execute: undefined,
      parameters: undefined,
      actions: ['create-agent-generation'],
      preset_parameters: { agent_id: childAgentId },
    });
    askChild = `${ask.name}_create-agent-generation`;
    parentAgentId = await turn.createAgent({
      tool_bindings: [{ tool_id: ask.id }],
    });
  });

  afterAll(async () => {
    await turn.close();
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
  });

  test('records the actor on the node and the delegated generation', async () => {
    const actorId = await createActor();
    const orchestrationId = await orchestrationOf(
      proposeCalls([{ name: askChild, args: { messages: HELLO } }]).content
    );

    const res = await run({
      orchestration_id: orchestrationId,
      actor_id: actorId,
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('completed');
    expect(await generationsOfRun(res.body.id)).toEqual([
      { nodeId: 'ask', actorId },
      { nodeId: null, actorId },
    ]);
  });

  test("holds the node's generation to the actor's token quota", async () => {
    const actorId = await createActor();
    const quota = await turn.api().post('/api/v1/quotas').send({
      project_id: turn.projectId,
      scope: 'actor',
      scope_ref: actorId,
      metric: 'tokens',
      window: 'calendar_month',
      limit: 1,
    });
    expect(quota.status).toBe(201);
    const orchestrationId = await orchestrationOf(answerWith('one').content);

    const first = await run({
      orchestration_id: orchestrationId,
      actor_id: actorId,
    });
    expect(first.body.status).toBe('completed');
    const second = await run({
      orchestration_id: orchestrationId,
      actor_id: actorId,
    });

    expect(second.body.status).toBe('failed');
    expect(second.body.error.code).toBe('QUOTA_EXCEEDED');
    const other = await run({
      orchestration_id: orchestrationId,
      actor_id: await createActor(),
    });
    expect(other.body.status).toBe('completed');
  });

  test("bills the knowledge node's query embedding to the actor", async () => {
    const actorId = await createActor();
    const created = await turn
      .api()
      .post('/api/v1/orchestrations')
      .send({
        project_id: turn.projectId,
        name: turn.unique('orch'),
        nodes: [
          {
            id: 'search',
            type: 'knowledge',
            input_mapping: { query: { var: 'input.question' } },
          },
        ],
        edges: [],
      });
    expect(created.status).toBe(201);

    const res = await run({
      orchestration_id: created.body.id,
      actor_id: actorId,
      input: { question: turn.unique('question') },
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('completed');
    const usage = await turn
      .api()
      .get(`/api/v1/usage/events?actor_id=${actorId}&source=embedding`);
    expect(usage.status).toBe(200);
    expect(usage.body.data).toHaveLength(1);
  });

  test('an actor_id a run bag names is stripped, never served', async () => {
    const orchestrationId = await orchestrationOf(answerWith('one').content);

    const res = await run({
      orchestration_id: orchestrationId,
      tool_context: { actor_id: await createActor() },
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('completed');
    expect(await generationsOfRun(res.body.id)).toEqual([
      { nodeId: 'ask', actorId: null },
    ]);
  });

  test("a direct generation never runs for its caller bag's actor_id", async () => {
    const res = await turn
      .api()
      .post(`/api/v1/agents/${parentAgentId}/generate?wait=true`)
      .send({
        messages: [{ role: 'user', content: answerWith('one').content }],
        tool_context: { actor_id: await createActor() },
      });

    expect(res.status).toBe(200);
    const generation = await db.Generation.findOne({
      where: { publicId: res.body.id },
    });
    expect(generation?.startedByActorId).toBeNull();
  });

  test('a run naming no actor stays unattributed', async () => {
    const orchestrationId = await orchestrationOf(
      proposeCalls([{ name: askChild, args: { messages: HELLO } }]).content
    );

    const res = await run({ orchestration_id: orchestrationId });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('completed');
    expect(await generationsOfRun(res.body.id)).toEqual([
      { nodeId: 'ask', actorId: null },
      { nodeId: null, actorId: null },
    ]);
  });
});
