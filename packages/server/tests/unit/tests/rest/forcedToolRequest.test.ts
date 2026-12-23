import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/**
 * A step rule forcing a tool on a model whose vendor refuses the forcing: what
 * the vendor is sent, and that the request made for the tool is recorded
 * nowhere a caller reads.
 */
describe('A forced tool on a model that cannot be forced', () => {
  const ASKED = 'Before answering, call the `alpha_tool` tool.';

  let stubServer: Server;
  let requestBodies: Array<Record<string, unknown>>;
  let answerCalls: boolean;
  let token: string;
  let agentId: string;

  const startStubServer = async (): Promise<string> => {
    stubServer = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        const body = JSON.parse(raw);
        requestBodies.push(body);
        const calls = answerCalls && !raw.includes('tool_result');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_stub',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5-6',
            stop_reason: calls ? 'tool_use' : 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 4, output_tokens: 2 },
            content: [
              { type: 'thinking', thinking: 'hm', signature: 'sig_stub' },
              calls
                ? {
                    type: 'tool_use',
                    id: 'toolu_stub_1',
                    name: 'alpha_tool',
                    input: {},
                  }
                : { type: 'text', text: 'done' },
            ],
          })
        );
      });
    });
    await new Promise<void>((resolve) => {
      stubServer.listen(0, '127.0.0.1', resolve);
    });
    const { port } = stubServer.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  };

  beforeAll(async () => {
    const baseUrl = await startStubServer();
    const setup = await setupProjectWithUsers({
      prefix: 'forcedtoolrequest',
      policyActions: [],
      createNoPermUser: false,
    });
    token = setup.adminToken;
    const client = authenticatedTestClient(token);
    const project_id = setup.projectId;

    const secret = await client
      .post('/api/v1/secrets')
      .send({ project_id, name: 'Stub Key', value: 'sk-ant-stub' });
    const provider = await client.post('/api/v1/ai-providers').send({
      project_id,
      name: 'Stub Anthropic',
      provider: 'anthropic',
      default_model: 'claude-sonnet-5-6',
      secret_id: secret.body.id,
      base_url: baseUrl,
    });
    const toolIds: string[] = [];
    for (const name of ['alpha_tool', 'beta_tool']) {
      const created = await client.post('/api/v1/tools').send({
        project_id,
        name,
        type: 'client',
        description: `The ${name} tool`,
        parameters: { type: 'object', properties: {} },
      });
      toolIds.push(created.body.id);
    }
    const agent = await client.post('/api/v1/agents').send({
      project_id,
      ai_provider_id: provider.body.id,
      model: 'claude-sonnet-5-6',
      name: 'Forced Tool Agent',
      instructions: 'Be terse.',
      prompt_caching: { enabled: true },
      tool_bindings: toolIds.map((tool_id) => {
        return { tool_id };
      }),
      step_rules: [
        { step: 1, tool_choice: { type: 'tool', tool_name: 'alpha_tool' } },
      ],
      max_steps: 4,
    });
    expect(agent.status).toBe(201);
    agentId = agent.body.id;
  });

  beforeEach(() => {
    requestBodies = [];
    answerCalls = true;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      stubServer.close(() => {
        return resolve();
      });
    });
  });

  describe('POST /api/v1/sessions/{session_id}/generate', () => {
    test('asks on the forced step only, and records the request nowhere', async () => {
      const client = authenticatedTestClient(token);
      const session = await client
        .post('/api/v1/sessions')
        .send({ agent_id: agentId });
      const said = await client
        .post(`/api/v1/sessions/${session.body.id}/messages`)
        .send({ message: 'go' });
      expect(said.status).toBeLessThan(300);

      const paused = await client.post(
        `/api/v1/sessions/${session.body.id}/generate?wait=true`
      );
      expect(paused.status).toBe(200);
      expect(paused.body.status).toBe('requires_action');
      const resumed = await client
        .post(
          `/api/v1/agents/${agentId}/generate/${paused.body.generation_id}/tool-outputs`
        )
        .send({
          tool_outputs: [{ tool_call_id: 'toolu_stub_1', output: 'ok' }],
        });
      expect(resumed.status).toBe(200);
      expect(resumed.body.status).toBe('completed');

      expect(requestBodies).toHaveLength(2);
      const [forced, after] = requestBodies;
      expect(forced.tool_choice).toEqual({ type: 'auto' });
      expect(JSON.stringify(forced.messages)).toContain(ASKED);
      expect([after.tools, after.system]).toEqual([
        forced.tools,
        forced.system,
      ]);
      expect(JSON.stringify(after)).not.toContain('Before answering');
      expect(JSON.stringify(after.messages)).not.toContain('sig_stub');

      const messages = await client.get(
        `/api/v1/sessions/${session.body.id}/messages`
      );
      expect(messages.status).toBe(200);
      const transcript = await client.get(
        `/api/v1/generations/${paused.body.generation_id}/transcript`
      );
      expect(transcript.status).toBe(200);
      const recorded = JSON.stringify([
        paused.body,
        resumed.body,
        messages.body,
        transcript.body,
      ]);
      expect(recorded).toContain('alpha_tool');
      expect(recorded).not.toContain('Before answering');
    });
  });

  describe('POST /api/v1/agents/{agent_id}/generate', () => {
    test('an answer without the call fails, with no second request', async () => {
      answerCalls = false;
      const res = await authenticatedTestClient(token)
        .post(`/api/v1/agents/${agentId}/generate?wait=true`)
        .send({ messages: [{ role: 'user', content: 'go' }] });

      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('AI_PROVIDER_ERROR');
      expect(res.body.error.message).toContain('alpha_tool');
      expect(requestBodies).toHaveLength(1);
    });
  });
});
