import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { createScopedPrincipal } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

describe('POST /api/v1/orchestration-runs with actor_id', () => {
  let turn: AgentToolTurn;
  let tool: { id: string; name: string };
  let toolChildId: string;

  const createActor = async (projectId?: string): Promise<string> => {
    const res = await turn
      .api()
      .post('/api/v1/actors')
      .send({
        project_id: projectId ?? turn.projectId,
        name: turn.unique('actor'),
      });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const createOrchestration = async (
    body: Record<string, unknown>
  ): Promise<string> => {
    const res = await turn
      .api()
      .post('/api/v1/orchestrations')
      .send({
        project_id: turn.projectId,
        name: turn.unique('orch'),
        edges: [],
        ...body,
      });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const loopOver = (extra: Record<string, unknown> = {}) => {
    return createOrchestration({
      nodes: [
        {
          id: 'fan',
          type: 'loop',
          orchestration_id: toolChildId,
          collection: 'state.input.items',
          item_variable: 'item',
          ...extra,
        },
      ],
    });
  };

  /** The `x-actor` header each call of the tool carried, after `since` calls. */
  const actorsSeen = (since: number): unknown[] => {
    return turn.target
      .requestsAt(`/${tool.name}`)
      .slice(since)
      .map((request) => {
        return request.headers['x-actor'];
      });
  };

  const callCount = (): number => {
    return turn.target.requestsAt(`/${tool.name}`).length;
  };

  const run = (body: Record<string, unknown>, token?: string) => {
    const client = token ? authenticatedTestClient(token) : turn.api();
    return client
      .post('/api/v1/orchestration-runs')
      .send({ wait: true, ...body });
  };

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'orchrunactor' });
    const name = turn.unique('actortool');
    tool = await turn.createTool({
      name,
      parameters: { type: 'object', properties: {} },
      execute: {
        url: `${turn.target.baseUrl}/${name}`,
        method: 'POST',
        headers: { 'x-actor': '{{context:actor_id}}' },
      },
    });
    toolChildId = await createOrchestration({
      nodes: [{ id: 'call', type: 'tool', tool_id: tool.id }],
    });
  });

  afterAll(async () => {
    await turn.close();
  });

  test("a tool node receives the run's actor", async () => {
    const actorId = await createActor();
    const before = callCount();

    const res = await run({ orchestration_id: toolChildId, actor_id: actorId });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('completed');
    expect(actorsSeen(before)).toEqual([actorId]);
  });

  test("each loop item's child run inherits the run's actor", async () => {
    const actorId = await createActor();
    const parentId = await loopOver();
    const before = callCount();

    const res = await run({
      orchestration_id: parentId,
      actor_id: actorId,
      input: { items: [1, 2] },
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('completed');
    expect(actorsSeen(before)).toEqual([actorId, actorId]);
  });

  test("each loop item's child run serves the actor its item_actor_id names", async () => {
    const first = await createActor();
    const second = await createActor();
    const parentId = await loopOver({ item_actor_id: { var: 'item.actor' } });
    const before = callCount();

    const res = await run({
      orchestration_id: parentId,
      input: { items: [{ actor: first }, { actor: second }] },
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('completed');
    expect(actorsSeen(before).sort()).toEqual([first, second].sort());
  });

  test('an item_actor_id of null keeps the run actor for that item', async () => {
    const runActor = await createActor();
    const itemActor = await createActor();
    const parentId = await loopOver({ item_actor_id: { var: 'item.actor' } });
    const before = callCount();

    const res = await run({
      orchestration_id: parentId,
      actor_id: runActor,
      input: { items: [{ actor: itemActor }, {}] },
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('completed');
    expect(actorsSeen(before).sort()).toEqual([itemActor, runActor].sort());
  });

  test('an item naming an unknown actor fails that item under collect', async () => {
    const actorId = await createActor();
    const parentId = await loopOver({
      item_actor_id: { var: 'item.actor' },
      on_item_error: 'collect',
      state_mapping: { 'state.results': { var: 'output.results' } },
    });
    const before = callCount();

    const res = await run({
      orchestration_id: parentId,
      input: { items: [{ actor: actorId }, { actor: 'actor_doesnotexist0' }] },
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('completed');
    expect(actorsSeen(before)).toEqual([actorId]);
    expect(res.body.state.results[1].error.code).toBe('ACTOR_NOT_FOUND');
  });

  test('an item naming an unknown actor fails the node under fail', async () => {
    const parentId = await loopOver({ item_actor_id: { var: 'item.actor' } });
    const before = callCount();

    const res = await run({
      orchestration_id: parentId,
      input: { items: [{ actor: 'actor_doesnotexist0' }] },
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('failed');
    expect(res.body.error.code).toBe('ACTOR_NOT_FOUND');
    expect(callCount()).toBe(before);
  });

  test('an item_actor_id evaluating to a non-string fails the item', async () => {
    const parentId = await loopOver({ item_actor_id: { var: 'item.actor' } });
    const before = callCount();

    const res = await run({
      orchestration_id: parentId,
      input: { items: [{ actor: 42 }] },
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('failed');
    expect(res.body.error.code).toBe('LOOP_ITEM_ACTOR_INVALID');
    expect(callCount()).toBe(before);
  });

  test('a run naming no actor gives a tool keyed by actor_id none', async () => {
    const before = callCount();

    const res = await run({ orchestration_id: toolChildId });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('failed');
    expect(res.body.error.code).toBe('MISSING_TOOL_CONTEXT_KEY');
    expect(callCount()).toBe(before);
  });

  test('actor_id inside tool_context is still refused', async () => {
    const actorId = await createActor();
    const before = callCount();

    const res = await run({
      orchestration_id: toolChildId,
      tool_context: { actor_id: actorId },
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('failed');
    expect(res.body.error.code).toBe('MISSING_TOOL_CONTEXT_KEY');
    expect(callCount()).toBe(before);
  });

  test('an unknown actor is refused with ACTOR_NOT_FOUND', async () => {
    const before = callCount();

    const res = await run({
      orchestration_id: toolChildId,
      actor_id: 'actor_doesnotexist0',
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('ACTOR_NOT_FOUND');
    expect(callCount()).toBe(before);
  });

  test('an actor of another project is refused with ACTOR_NOT_FOUND', async () => {
    const other = await turn
      .api()
      .post('/api/v1/projects')
      .send({ name: turn.unique('other') });
    expect(other.status).toBe(201);
    const actorId = await createActor(other.body.id);

    const res = await run({ orchestration_id: toolChildId, actor_id: actorId });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('ACTOR_NOT_FOUND');
  });

  test('the caller must be allowed actors:GetActor on the actor', async () => {
    const actorId = await createActor();
    const callerToken = await createScopedPrincipal({
      adminToken: turn.adminToken,
      projectId: turn.projectId,
      username: turn.unique('runcaller'),
      actions: [
        'orchestrations:StartRun',
        'orchestrations:GetRun',
        'tools:CallTool',
      ],
    });
    const before = callCount();

    const res = await run(
      { orchestration_id: toolChildId, actor_id: actorId },
      callerToken
    );

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(res.body.error.message).toContain('actors:GetActor');
    expect(callCount()).toBe(before);
  });

  test('a non-string actor_id is refused with VALIDATION_FAILED', async () => {
    const res = await run({ orchestration_id: toolChildId, actor_id: 42 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('401 without a credential', async () => {
    const res = await testClient
      .post('/api/v1/orchestration-runs')
      .send({ orchestration_id: toolChildId, actor_id: 'actor_x' });

    expect(res.status).toBe(401);
  });
});
