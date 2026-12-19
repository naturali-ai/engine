import { pendingGenerations } from 'src/lib/agentGenerationHelpers';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import {
  type ChatCompletionsStub,
  startChatCompletionsStub,
  textCompletion,
  toolCallCompletion,
} from '../../fixtures/chatCompletionsStub';
import { pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

/**
 * A session or conversation turn's `model` replaces the agent's model on its
 * pinned AI provider, for that turn. Driven against a local OpenAI-compatible
 * stub, which records the model each call asked for.
 */
describe('Generation model override', () => {
  let adminToken: string;
  let projectId: string;
  let stub: ChatCompletionsStub;
  let providerId: string;
  let agentId: string;
  let toolAgentId: string;

  const requestedModels = (): unknown[] => {
    return stub.completions.map((request) => {
      return request.body.model;
    });
  };

  const createAgent = async (body: Record<string, unknown>) => {
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/agents')
      .send({ project_id: projectId, ...body });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const createSession = async (agent: string): Promise<string> => {
    const created = await authenticatedTestClient(adminToken)
      .post('/api/v1/sessions')
      .send({ agent_id: agent });
    expect(created.status).toBe(201);
    const added = await authenticatedTestClient(adminToken)
      .post(`/api/v1/sessions/${created.body.id}/messages`)
      .send({ message: 'hello' });
    expect(added.status).toBe(201);
    return created.body.id;
  };

  const createConversation = async (): Promise<string> => {
    const created = await authenticatedTestClient(adminToken)
      .post('/api/v1/conversations')
      .send({ project_id: projectId });
    expect(created.status).toBe(201);
    const added = await authenticatedTestClient(adminToken)
      .post(`/api/v1/conversations/${created.body.id}/messages`)
      .send({ message: 'hello', role: 'user' });
    expect(added.status).toBe(201);
    return created.body.id;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'modeloverride',
      policyActions: [],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    stub = await startChatCompletionsStub();

    const provider = await authenticatedTestClient(adminToken)
      .post('/api/v1/ai-providers')
      .send({
        project_id: projectId,
        name: 'modeloverride-provider',
        provider: 'ollama',
        default_model: 'provider-default',
        base_url: stub.baseUrl,
      });
    expect(provider.status).toBe(201);
    providerId = provider.body.id;
    agentId = await createAgent({
      name: 'modeloverride-agent',
      ai_provider_id: providerId,
      model: 'agent-model',
    });
    const clientTool = await authenticatedTestClient(adminToken)
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: 'modeloverride_lookup',
        type: 'client',
        parameters: { type: 'object', properties: {} },
      });
    expect(clientTool.status).toBe(201);
    toolAgentId = await createAgent({
      name: 'modeloverride-tool-agent',
      ai_provider_id: providerId,
      model: 'agent-model',
      tool_bindings: [{ tool_id: clientTool.body.id }],
      tool_choice: 'auto',
    });
  });

  beforeEach(() => {
    stub.completions.length = 0;
    stub.reply(textCompletion('answer'));
  });

  afterAll(async () => {
    await stub.close();
  });

  describe('POST /api/v1/sessions/{session_id}/generate', () => {
    test('runs the turn on the model the request names', async () => {
      const sessionId = await createSession(agentId);

      const res = await authenticatedTestClient(adminToken)
        .post(`/api/v1/sessions/${sessionId}/generate?wait=true`)
        .send({ model: 'override-model' });

      expect(res.status).toBe(200);
      expect(requestedModels()).toEqual(['override-model']);
    });

    test('runs the turn on the agent model when the request names none', async () => {
      const sessionId = await createSession(agentId);

      const res = await authenticatedTestClient(adminToken)
        .post(`/api/v1/sessions/${sessionId}/generate?wait=true`)
        .send({});

      expect(res.status).toBe(200);
      expect(requestedModels()).toEqual(['agent-model']);
    });

    test('a background turn runs on the model the request names', async () => {
      const sessionId = await createSession(agentId);

      const res = await authenticatedTestClient(adminToken)
        .post(`/api/v1/sessions/${sessionId}/generate`)
        .send({ model: 'background-model' });
      expect(res.status).toBe(202);

      await pollUntil({
        read: async () => {
          const generation = await authenticatedTestClient(adminToken).get(
            `/api/v1/generations/${res.body.generation_id}`
          );
          return generation.body.status as string;
        },
        done: (status) => {
          return status === 'completed';
        },
      });
      expect(requestedModels()).toEqual(['background-model']);
    });

    test.each([
      ['in memory', false],
      ['after a restart', true],
    ])(
      'a turn resumed from a client tool %s keeps the model the request named',
      async (_label, restart) => {
        const sessionId = await createSession(toolAgentId);
        stub.reply(
          toolCallCompletion([{ id: 'call_1', name: 'modeloverride_lookup' }]),
          textCompletion('done')
        );

        const paused = await authenticatedTestClient(adminToken)
          .post(`/api/v1/sessions/${sessionId}/generate?wait=true`)
          .send({ model: 'resumed-model' });
        expect(paused.status).toBe(200);
        expect(paused.body.status).toBe('requires_action');
        if (restart) pendingGenerations.delete(paused.body.generation_id);

        const resumed = await authenticatedTestClient(adminToken)
          .post(`/api/v1/sessions/${sessionId}/tool-outputs`)
          .send({
            generation_id: paused.body.generation_id,
            tool_outputs: [{ tool_call_id: 'call_1', output: 'found' }],
          });
        expect(resumed.status).toBe(200);
        expect(requestedModels()).toEqual(['resumed-model', 'resumed-model']);
      }
    );

    test('refuses a model the agent has no pinned provider to run on', async () => {
      const route = await authenticatedTestClient(adminToken)
        .post('/api/v1/model-routes')
        .send({
          project_id: projectId,
          name: 'modeloverride-route',
          targets: [{ ai_provider_id: providerId, model: 'route-model' }],
        });
      expect(route.status).toBe(201);
      const routedAgent = await createAgent({
        name: 'modeloverride-routed',
        model_route_id: route.body.id,
      });
      const sessionId = await createSession(routedAgent);

      const res = await authenticatedTestClient(adminToken)
        .post(`/api/v1/sessions/${sessionId}/generate`)
        .send({ model: 'override-model' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(stub.completions).toHaveLength(0);
    });

    test('refuses a model the pinned provider does not serve', async () => {
      const aliased = await authenticatedTestClient(adminToken)
        .post('/api/v1/ai-providers')
        .send({
          project_id: projectId,
          name: 'modeloverride-aliased',
          provider: 'ollama',
          default_model: 'served',
          base_url: stub.baseUrl,
          model_aliases: { served: 'served' },
          model_aliases_only: true,
        });
      expect(aliased.status).toBe(201);
      const aliasedAgent = await createAgent({
        name: 'modeloverride-aliased-agent',
        ai_provider_id: aliased.body.id,
      });
      const sessionId = await createSession(aliasedAgent);

      const res = await authenticatedTestClient(adminToken)
        .post(`/api/v1/sessions/${sessionId}/generate?wait=true`)
        .send({ model: 'not-served' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('MODEL_NOT_OFFERED');
      expect(stub.completions).toHaveLength(0);
    });
  });

  describe('POST /api/v1/conversations/{conversation_id}/generate', () => {
    test('runs the turn on the model the request names', async () => {
      const conversationId = await createConversation();

      const res = await authenticatedTestClient(adminToken)
        .post(`/api/v1/conversations/${conversationId}/generate?wait=true`)
        .send({ agent_id: agentId, model: 'override-model' });

      expect(res.status).toBe(200);
      expect(requestedModels()).toEqual(['override-model']);
    });
  });
});
