import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import {
  startStubChatProvider,
  type StubChatProvider,
  stubCompletion,
} from '../../fixtures/stubChatProvider';
import { authenticatedTestClient, testClient } from '../../testClient';

const ACTIONS = [
  'deciders:CreateDecider',
  'deciders:CreateDecision',
  'deciders:CreateInlineDecision',
  'deciders:GetDecision',
  'deciders:AnswerDecision',
  'agents:CreateAgentGeneration',
  'tools:CallTool',
];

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

describe('Decisions — the value question', () => {
  let chat: StubChatProvider;
  let toolServer: Server;
  let modelAnswer: unknown = { shipping: { city: 'Lisbon' } };
  let toolAnswer: unknown = { answers: [{ name: 'shipping', value: {} }] };

  let userToken: string;
  let noPermToken: string;
  let projectId: string;
  let agentId: string;
  let toolId: string;
  let seq = 0;

  const unique = (base: string): string => {
    seq += 1;
    return `${base}-${seq}`;
  };

  const inline = (body: Record<string, unknown>, token = userToken) => {
    return authenticatedTestClient(token)
      .post('/api/v1/decisions')
      .send({
        project_id: projectId,
        answerer: { type: 'person' },
        questions: [SHIPPING],
        input: 'Order 1042',
        ...body,
      });
  };

  const answer = (decisionId: string, answers: unknown, token = userToken) => {
    return authenticatedTestClient(token)
      .post(`/api/v1/decisions/${decisionId}/answer`)
      .send({ answers });
  };

  const pending = async (): Promise<string> => {
    const res = await inline({});
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('pending');
    return res.body.id as string;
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
    toolServer = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(toolAnswer));
      });
    });
    await new Promise<void>((resolve) => {
      toolServer.listen(0, '127.0.0.1', resolve);
    });
    const { port } = toolServer.address() as AddressInfo;

    const setup = await setupProjectWithUsers({
      prefix: 'decisionsvalue',
      policyActions: ACTIONS,
      createNoPermUser: true,
    });
    userToken = setup.userToken;
    noPermToken = setup.noPermToken!;
    projectId = setup.projectId;

    const provider = await authenticatedTestClient(setup.adminToken)
      .post('/api/v1/ai-providers')
      .send({
        project_id: projectId,
        name: unique('provider'),
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: chat.baseUrl,
      });
    expect(provider.status).toBe(201);
    const agent = await authenticatedTestClient(setup.adminToken)
      .post('/api/v1/agents')
      .send({
        project_id: projectId,
        ai_provider_id: provider.body.id,
        name: unique('judge'),
        instructions: 'You read orders.',
      });
    expect(agent.status).toBe(201);
    agentId = agent.body.id as string;
    const tool = await authenticatedTestClient(setup.adminToken)
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: unique('tool'),
        type: 'http',
        description: 'Answers a question set',
        parameters: { type: 'object', additionalProperties: true },
        execute: { url: `http://127.0.0.1:${port}/engine`, method: 'POST' },
      });
    expect(tool.status).toBe(201);
    toolId = tool.body.id as string;
  });

  afterAll(async () => {
    await chat.close();
    await new Promise<void>((resolve) => {
      toolServer.close(() => {
        resolve();
      });
    });
  });

  describe('POST /api/v1/deciders', () => {
    test('a value question is stored with its schema', async () => {
      const res = await authenticatedTestClient(userToken)
        .post('/api/v1/deciders')
        .send({
          project_id: projectId,
          name: unique('shipping'),
          answerer: { type: 'person' },
          questions: [SHIPPING],
        });

      expect(res.status).toBe(201);
      expect(res.body.questions).toEqual([SHIPPING]);
    });

    test.each([
      ['no schema', { type: 'value', name: 'q', instructions: 'x' }],
      [
        'a schema that is not an object',
        { type: 'value', name: 'q', instructions: 'x', schema: 'string' },
      ],
      [
        'a schema that does not compile',
        {
          type: 'value',
          name: 'q',
          instructions: 'x',
          schema: { type: 'object', required: 'city' },
        },
      ],
      ['choices on a value question', { ...SHIPPING, choices: [] }],
    ])('%s is refused with 400', async (_label, question) => {
      const res = await authenticatedTestClient(userToken)
        .post('/api/v1/deciders')
        .send({
          project_id: projectId,
          name: unique('bad'),
          answerer: { type: 'person' },
          questions: [question],
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('POST /api/v1/decisions/{decision_id}/answer', () => {
    test('a value satisfying the schema completes the decision', async () => {
      const id = await pending();

      const res = await answer(id, [
        { name: 'shipping', value: { city: 'Porto' } },
      ]);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('completed');
      const read = {
        type: 'value',
        name: 'shipping',
        value: { city: 'Porto' },
      };
      expect(res.body.answers).toEqual([read]);
      expect(res.body.answers_by_name).toEqual({ shipping: read });
    });

    test('a value the schema refuses is 400 naming the path, and the decision stays pending', async () => {
      const id = await pending();

      const res = await answer(id, [{ name: 'shipping', value: { zip: 1 } }]);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.message).toContain('answers[0].value');
      expect(res.body.error.message).toContain('/city');
      const read = await authenticatedTestClient(userToken).get(
        `/api/v1/decisions/${id}`
      );
      expect(read.body.status).toBe('pending');
    });

    test('a missing value is 400', async () => {
      const id = await pending();

      const res = await answer(id, [{ name: 'shipping' }]);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('another answer field is 400', async () => {
      const id = await pending();

      const res = await answer(id, [
        { name: 'shipping', value: { city: 'Porto' }, choice: 'x' },
      ]);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('unauthenticated request returns 401', async () => {
      const id = await pending();

      const res = await testClient
        .post(`/api/v1/decisions/${id}/answer`)
        .send({ answers: [{ name: 'shipping', value: { city: 'Porto' } }] });

      expect(res.status).toBe(401);
    });

    test('a user without the permission cannot answer', async () => {
      const id = await pending();

      const res = await answer(
        id,
        [{ name: 'shipping', value: { city: 'Porto' } }],
        noPermToken
      );

      expect([403, 404]).toContain(res.status);
    });
  });

  describe('POST /api/v1/decisions with a machine answerer', () => {
    test('an agent answers with structured output satisfying the schema', async () => {
      modelAnswer = { shipping: { city: 'Lisbon' } };

      const res = await inline({
        answerer: { type: 'agent', id: agentId },
        wait: true,
      });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('completed');
      expect(res.body.answers).toEqual([
        { type: 'value', name: 'shipping', value: { city: 'Lisbon' } },
      ]);
    });

    test('an agent answer the schema refuses fails the decision with DECISION_ANSWER_INVALID', async () => {
      modelAnswer = { shipping: { town: 'Lisbon' } };

      const res = await inline({
        answerer: { type: 'agent', id: agentId },
        wait: true,
      });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('failed');
      expect(res.body.error.code).toBe('DECISION_ANSWER_INVALID');
    });

    test('a tool answers by returning the value', async () => {
      toolAnswer = {
        answers: [{ type: 'value', name: 'shipping', value: { city: 'Faro' } }],
      };

      const res = await inline({
        answerer: { type: 'tool', id: toolId },
        wait: true,
      });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('completed');
      expect(res.body.answers).toEqual([
        { type: 'value', name: 'shipping', value: { city: 'Faro' } },
      ]);
    });

    test('a tool value the schema refuses fails the decision with DECISION_ANSWER_INVALID', async () => {
      toolAnswer = { answers: [{ name: 'shipping', value: 'Faro' }] };

      const res = await inline({
        answerer: { type: 'tool', id: toolId },
        wait: true,
      });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('failed');
      expect(res.body.error.code).toBe('DECISION_ANSWER_INVALID');
    });
  });
});
