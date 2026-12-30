import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { pollUntil } from '../../fixtures/poll';
import { answerWith, proposeCalls } from '../../fixtures/scriptedModel';

/**
 * A chat completion or an embedding a `builtin` tool makes for an actor is
 * that actor's spend: metered for it and held to its quotas. One made for no
 * actor is the project's alone.
 */

type UsageEvent = { source: string | null; actor_id: string | null };

describe('Model spend of a builtin tool call serving an actor', () => {
  let turn: AgentToolTurn;
  let toolId: string;
  let providerId: string;
  let toolName: string;
  let agentId: string;

  const createActor = async (): Promise<string> => {
    const res = await turn
      .api()
      .post('/api/v1/actors')
      .send({ project_id: turn.projectId, name: turn.unique('actor') });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const complete = (actorId?: string) => {
    return turn
      .api()
      .post(`/api/v1/tools/${toolId}/call`)
      .send({
        action: 'create-chat-completion',
        input: {
          ai_provider_id: providerId,
          messages: [answerWith('hi')],
        },
        ...(actorId ? { actor_id: actorId } : {}),
      });
  };

  const embed = (actorId?: string) => {
    return turn
      .api()
      .post(`/api/v1/tools/${toolId}/call`)
      .send({
        action: 'create-embeddings',
        input: { input: 'one two three' },
        ...(actorId ? { actor_id: actorId } : {}),
      });
  };

  /** The model spend events of `source` the meter recorded, once it has. */
  const spendOf = async (args: {
    source: string;
    count: number;
  }): Promise<UsageEvent[]> => {
    return pollUntil({
      read: async () => {
        const res = await turn
          .api()
          .get('/api/v1/usage/events')
          .query({ meter_type: 'llm_tokens', source: args.source, limit: 100 });
        expect(res.status).toBe(200);
        return res.body.data as UsageEvent[];
      },
      done: (rows) => {
        return rows.length >= args.count;
      },
    });
  };

  const spentBy = async (args: {
    source: string;
    actorId: string | null;
  }): Promise<number> => {
    const rows = await spendOf({ source: args.source, count: 1 });
    return rows.filter((row) => {
      return row.actor_id === args.actorId;
    }).length;
  };

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'builtinmodelspend' });
    const provider = await turn
      .api()
      .post('/api/v1/ai-providers')
      .send({
        project_id: turn.projectId,
        name: turn.unique('provider'),
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: turn.model.baseUrl,
      });
    expect(provider.status).toBe(201);
    providerId = provider.body.id;
    const tool = await turn.createTool({
      type: 'builtin',
      execute: undefined,
      parameters: undefined,
      actions: ['create-chat-completion', 'create-embeddings'],
    });
    toolId = tool.id;
    toolName = tool.name;
    agentId = await turn.createAgent({ tool_bindings: [{ tool_id: tool.id }] });
  });

  afterAll(async () => {
    await turn.close();
  });

  describe('chat completion', () => {
    test('is metered for the actor the call serves', async () => {
      const actorId = await createActor();

      const res = await complete(actorId);

      expect(res.status).toBe(200);
      expect(await spentBy({ source: 'chat', actorId })).toBe(1);
    });

    test("is refused once the actor's quota is spent", async () => {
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
      expect((await complete(actorId)).status).toBe(200);
      await pollUntil({
        read: () => {
          return spentBy({ source: 'chat', actorId });
        },
        done: (count) => {
          return count === 1;
        },
      });

      const refused = await complete(actorId);

      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('QUOTA_EXCEEDED');
      expect((await complete(await createActor())).status).toBe(200);
    });
  });

  test("a session turn's completion is metered for the session's actor", async () => {
    const actorId = await createActor();
    const session = await turn
      .api()
      .post('/api/v1/sessions')
      .send({ agent_id: agentId, actor_id: actorId });
    expect(session.status).toBe(201);
    const call = {
      name: `${toolName}_create-chat-completion`,
      args: { ai_provider_id: providerId, messages: [answerWith('hi')] },
    };
    const message = await turn
      .api()
      .post(`/api/v1/sessions/${session.body.id}/messages`)
      .send({ message: proposeCalls([call]).content });
    expect(message.status).toBe(201);

    const res = await turn
      .api()
      .post(`/api/v1/sessions/${session.body.id}/generate?wait=true`);

    expect(res.status).toBe(200);
    expect(await spentBy({ source: 'chat', actorId })).toBe(1);
  });

  describe('embeddings', () => {
    test('are metered for the actor the call serves', async () => {
      const actorId = await createActor();

      const res = await embed(actorId);

      expect(res.status).toBe(200);
      expect(await spentBy({ source: 'embedding', actorId })).toBe(1);
    });
  });

  test('a call serving no actor is the project spend alone', async () => {
    const before = (await spendOf({ source: 'chat', count: 0 })).length;

    const res = await complete();

    expect(res.status).toBe(200);
    const rows = await spendOf({ source: 'chat', count: before + 1 });
    expect(rows[0].actor_id).toBeNull();
  });
});
