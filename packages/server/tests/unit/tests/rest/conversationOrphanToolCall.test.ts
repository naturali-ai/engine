import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import {
  type ChatCompletionsStub,
  type RecordedRequest,
  startChatCompletionsStub,
  type StubReply,
  textCompletion,
} from '../../fixtures/chatCompletionsStub';
import { authenticatedTestClient } from '../../testClient';

/**
 * A provider can stop a turn mid tool call (`content_filter`, `length`): the
 * call is never run, so it has no result. A vendor refuses any later prompt
 * that carries a call without its result, so the next turn must not replay it.
 */
describe('A turn cut mid tool call', () => {
  let adminToken: string;
  let projectId: string;
  let stub: ChatCompletionsStub;
  let agentId: string;

  const cutToolCall = (id: string): StubReply => {
    return {
      body: {
        id: 'chatcmpl-cut',
        object: 'chat.completion',
        created: 0,
        model: 'stub-model',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id,
                  type: 'function',
                  function: { name: 'orphan_list-files', arguments: '{}' },
                },
              ],
            },
            finish_reason: 'content_filter',
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      },
    };
  };

  /** The call ids a request sends, and the ids its tool messages answer. */
  const toolCallIds = (request: RecordedRequest) => {
    const messages = Array.isArray(request.body.messages)
      ? (request.body.messages as Array<Record<string, unknown>>)
      : [];
    const called = messages.flatMap((message) => {
      return Array.isArray(message.tool_calls)
        ? (message.tool_calls as Array<{ id: string }>).map((call) => {
            return call.id;
          })
        : [];
    });
    const answered = messages
      .filter((message) => {
        return message.role === 'tool';
      })
      .map((message) => {
        return message.tool_call_id;
      });
    return { called, answered };
  };

  const ask = async (conversationId: string, text: string) => {
    const added = await authenticatedTestClient(adminToken)
      .post(`/api/v1/conversations/${conversationId}/messages`)
      .send({ message: text, role: 'user' });
    expect(added.status).toBe(201);
    return authenticatedTestClient(adminToken)
      .post(`/api/v1/conversations/${conversationId}/generate?wait=true`)
      .send({ agent_id: agentId });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'orphancall',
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
        name: 'orphancall-provider',
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: stub.baseUrl,
      });
    expect(provider.status).toBe(201);
    const tool = await authenticatedTestClient(adminToken)
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: 'orphan',
        type: 'builtin',
        actions: ['list-files'],
      });
    expect(tool.status).toBe(201);
    const agent = await authenticatedTestClient(adminToken)
      .post('/api/v1/agents')
      .send({
        project_id: projectId,
        name: 'orphancall-agent',
        ai_provider_id: provider.body.id,
        tool_bindings: [{ tool_id: tool.body.id }],
        tool_choice: 'auto',
      });
    expect(agent.status).toBe(201);
    agentId = agent.body.id;
  });

  beforeEach(() => {
    stub.completions.length = 0;
  });

  afterAll(async () => {
    await stub.close();
  });

  describe('POST /api/v1/conversations/{conversation_id}/generate', () => {
    test('the next turn generates without replaying the call that has no result', async () => {
      const created = await authenticatedTestClient(adminToken)
        .post('/api/v1/conversations')
        .send({ project_id: projectId });
      expect(created.status).toBe(201);
      stub.reply(cutToolCall('call_cut'), textCompletion('next answer'));

      const cut = await ask(created.body.id, 'list my files');
      expect(cut.status).toBe(200);

      const next = await ask(created.body.id, 'and now?');
      expect(next.status).toBe(200);
      expect(stub.completions).toHaveLength(2);
      const { called, answered } = toolCallIds(stub.completions[1]);
      expect(called).not.toContain('call_cut');
      expect(
        called.every((id) => {
          return answered.includes(id);
        })
      ).toBe(true);
    });

    test('a call that ran keeps replaying with its result', async () => {
      const created = await authenticatedTestClient(adminToken)
        .post('/api/v1/conversations')
        .send({ project_id: projectId });
      expect(created.status).toBe(201);
      stub.reply(
        {
          body: {
            ...(cutToolCall('call_ran').body as Record<string, unknown>),
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_ran',
                      type: 'function',
                      function: { name: 'orphan_list-files', arguments: '{}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          },
        },
        textCompletion('listed'),
        textCompletion('next answer')
      );

      const first = await ask(created.body.id, 'list my files');
      expect(first.status).toBe(200);

      const next = await ask(created.body.id, 'and now?');
      expect(next.status).toBe(200);
      const { called, answered } = toolCallIds(stub.completions[2]);
      expect(called).toContain('call_ran');
      expect(answered).toContain('call_ran');
    });
  });
});
