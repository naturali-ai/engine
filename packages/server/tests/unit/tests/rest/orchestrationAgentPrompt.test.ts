import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import {
  startStubChatProvider,
  type StubChatProvider,
  stubCompletion,
} from '../../fixtures/stubChatProvider';
import { authenticatedTestClient } from '../../testClient';

// An `agent` node's `prompt` leads its user message, the `input_mapping`
// result following as context lines; `prompt` on any other node type is
// refused. Asserted on what the provider receives.

/** A chat message's text, whether sent as a string or as content parts. */
const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content);
  return content
    .map((part: { text?: unknown }) => {
      return typeof part.text === 'string' ? part.text : '';
    })
    .join('');
};

describe('Orchestration agent node prompt', () => {
  let chat: StubChatProvider;
  let userMessages: string[] = [];
  let adminToken: string;
  let userToken: string;
  let projectId: string;
  let agentId: string;
  let seq = 0;

  const unique = (base: string): string => {
    seq += 1;
    return `${base}-${seq}`;
  };

  const createOrchestration = (nodes: unknown[]) => {
    return authenticatedTestClient(userToken)
      .post('/api/v1/orchestrations')
      .send({
        project_id: projectId,
        name: unique('agent-prompt'),
        nodes,
        edges: [],
      });
  };

  /** The user message the node's generation sent to the provider. */
  const sentMessage = async (args: {
    node: Record<string, unknown>;
    input?: Record<string, unknown>;
  }): Promise<string> => {
    const created = await createOrchestration([
      { id: 'ask', type: 'agent', agent_id: agentId, ...args.node },
    ]);
    expect(created.status).toBe(201);
    userMessages = [];
    const run = await authenticatedTestClient(userToken)
      .post('/api/v1/orchestration-runs')
      .send({
        wait: true,
        orchestration_id: created.body.id,
        input: args.input ?? {},
      });
    expect(run.status).toBe(201);
    expect(run.body.status).toBe('completed');
    expect(userMessages).toHaveLength(1);
    return userMessages[0];
  };

  const expectPromptRefused = (res: {
    status: number;
    body: { error: { code: string; meta: { problems: unknown } } };
  }) => {
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('ORCHESTRATION_VALIDATION_FAILED');
    expect(res.body.error.meta.problems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'FIELD_NOT_ALLOWED',
          path: 'nodes[0].prompt',
        }),
      ])
    );
  };

  beforeAll(async () => {
    chat = await startStubChatProvider({
      reply: (request) => {
        const users = (request.messages ?? []).filter((message) => {
          return message.role === 'user';
        });
        userMessages.push(textOf(users[users.length - 1]?.content));
        return stubCompletion({ model: request.model, content: 'done' });
      },
    });
    const setup = await setupProjectWithUsers({
      prefix: 'orchprompt',
      policyActions: [
        'agents:CreateAgentGeneration',
        'orchestrations:CreateOrchestration',
        'orchestrations:UpdateOrchestration',
        'orchestrations:GetOrchestration',
        'orchestrations:StartRun',
        'orchestrations:GetRun',
        'orchestrations:ValidateOrchestration',
      ],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;

    const provider = await authenticatedTestClient(adminToken)
      .post('/api/v1/ai-providers')
      .send({
        project_id: projectId,
        name: unique('provider'),
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: chat.baseUrl,
      });
    expect(provider.status).toBe(201);
    const agent = await authenticatedTestClient(adminToken)
      .post('/api/v1/agents')
      .send({
        project_id: projectId,
        ai_provider_id: provider.body.id,
        name: unique('agent'),
      });
    expect(agent.status).toBe(201);
    agentId = agent.body.id as string;
  });

  afterAll(async () => {
    await chat.close();
  });

  describe('an agent node', () => {
    test('sends its prompt first, then the input_mapping result as context lines', async () => {
      const message = await sentMessage({
        node: {
          prompt: 'Summarize the ticket.',
          input_mapping: {
            ticket: { var: 'input.ticket' },
            priority: 'high',
          },
        },
        input: { ticket: 'Printer jams' },
      });

      expect(message).toBe(
        'Summarize the ticket.\n\nticket: "Printer jams"\npriority: "high"'
      );
    });

    test('with no input_mapping sends the prompt alone', async () => {
      const message = await sentMessage({
        node: { prompt: 'Say hello.' },
      });

      expect(message).toBe('Say hello.');
    });

    test('sends the prompt verbatim, never as a template', async () => {
      const message = await sentMessage({
        node: { prompt: 'Reply to {{input.name}} with { "var": "x" }.' },
        input: { name: 'Ada' },
      });

      expect(message).toBe('Reply to {{input.name}} with { "var": "x" }.');
    });

    test('with no prompt sends the input_mapping result alone', async () => {
      const message = await sentMessage({
        node: { input_mapping: { topic: { var: 'input.topic' } } },
        input: { topic: 'tides' },
      });

      expect(message).toBe('topic: "tides"');
    });

    test('reads its prompt back', async () => {
      const created = await createOrchestration([
        { id: 'ask', type: 'agent', agent_id: agentId, prompt: 'Say hello.' },
      ]);
      expect(created.status).toBe(201);

      const read = await authenticatedTestClient(userToken).get(
        `/api/v1/orchestrations/${created.body.id}`
      );

      expect(read.status).toBe(200);
      expect(read.body.nodes[0].prompt).toBe('Say hello.');
    });
  });

  describe('prompt on any other node type', () => {
    test.each([
      ['transform', { expression: 1 }],
      ['condition', { expression: 'yes' }],
      ['delay', { duration: '1s' }],
      ['knowledge', {}],
    ])('a %s node is refused at create', async (type, fields) => {
      const res = await createOrchestration([
        { id: 'n', type, prompt: 'Do the thing.', ...fields },
      ]);

      expectPromptRefused(res);
    });

    test('is refused on update', async () => {
      const created = await createOrchestration([
        { id: 'n', type: 'transform', expression: 1 },
      ]);
      expect(created.status).toBe(201);

      const res = await authenticatedTestClient(userToken)
        .patch(`/api/v1/orchestrations/${created.body.id}`)
        .send({
          nodes: [
            { id: 'n', type: 'transform', expression: 1, prompt: 'Do it.' },
          ],
        });

      expectPromptRefused(res);
    });

    test('is reported by validate', async () => {
      const res = await authenticatedTestClient(userToken)
        .post('/api/v1/orchestrations/validate')
        .send({
          nodes: [
            { id: 'n', type: 'transform', expression: 1, prompt: 'Do it.' },
          ],
          edges: [],
        });

      expect(res.status).toBe(200);
      expect(res.body.valid).toBe(false);
      expect(res.body.problems).toEqual([
        expect.objectContaining({
          code: 'FIELD_NOT_ALLOWED',
          path: 'nodes[0].prompt',
        }),
      ]);
    });
  });
});
