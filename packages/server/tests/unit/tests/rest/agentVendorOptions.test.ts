import { createHash } from 'node:crypto';
import type { Server, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * Vendor options (`providerOptions`) ride the AI SDK messages a turn stores:
 * here an Anthropic reasoning signature, which the stub binds to the model,
 * tools, system prompt and messages it was issued under and refuses under any
 * other, as the vendor does.
 * No response, trace or stored message a caller reads carries them.
 */
describe('Agent vendor options', () => {
  let stubServer: Server;
  let requestBodies: Array<Record<string, unknown>>;
  let token: string;
  let projectId: string;
  let agentId: string;
  let toolId: string;
  let refuseFinishedThinking = false;

  type Block = Record<string, unknown>;
  type WireMessage = { role: string; content: Block[] | string };

  const toolResultCount = (body: Record<string, unknown>): number => {
    return (JSON.stringify(body.messages).match(/"tool_result"/g) ?? []).length;
  };

  const thinkingSent = (body: Record<string, unknown>) => {
    return (body.messages as WireMessage[]).flatMap((message, index) => {
      return Array.isArray(message.content)
        ? message.content.flatMap((block) => {
            return block.type === 'thinking'
              ? [{ signature: String(block.signature), index }]
              : [];
          })
        : [];
    });
  };

  const signaturesSent = (body: Record<string, unknown>): string[] => {
    return thinkingSent(body).map(({ signature }) => {
      return signature;
    });
  };

  const unmarked = (value: unknown): unknown => {
    return JSON.parse(JSON.stringify(value), (key, inner) => {
      return key === 'cache_control' ? undefined : inner;
    });
  };

  /** What a signature binds: all that precedes message `end`, but thinking. */
  const boundDigest = (body: Record<string, unknown>, end?: number): string => {
    const messages = (body.messages as WireMessage[])
      .slice(0, end)
      .map((message) => {
        return Array.isArray(message.content)
          ? message.content.filter((block) => {
              return block.type !== 'thinking';
            })
          : message.content;
      });
    return createHash('sha256')
      .update(
        JSON.stringify(
          unmarked([body.model, body.tools, body.system, messages])
        )
      )
      .digest('hex')
      .slice(0, 12);
  };

  /** Where the turn being taken starts: the last message a person wrote. */
  const turnStart = (body: Record<string, unknown>): number => {
    return (body.messages as WireMessage[]).findLastIndex((message) => {
      return JSON.stringify(message.content).includes('[participant]');
    });
  };

  /** One tool call, then a text answer; every answer opens with signed thinking. */
  const startStubServer = async (): Promise<string> => {
    stubServer = createServer((req, res: ServerResponse) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        const body = JSON.parse(raw);
        requestBodies.push(body);
        const foreign = thinkingSent(body).some(({ signature, index }) => {
          return (
            !signature.endsWith(`|${boundDigest(body, index)}`) ||
            (refuseFinishedThinking && index < turnStart(body))
          );
        });
        if (foreign) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: 'Invalid signature in thinking block',
              },
            })
          );
          return;
        }
        const toolName = (
          body.tools as Array<{ name: string }> | undefined
        )?.[0]?.name;
        const messages = body.messages as WireMessage[];
        const callTool =
          toolName && toolResultCount({ messages: messages.slice(-1) }) === 0;
        const thinking = {
          type: 'thinking',
          thinking: 'considering',
          signature: `sig_${requestBodies.length}|${boundDigest(body)}`,
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_stub',
            type: 'message',
            role: 'assistant',
            model: 'claude-haiku-4-5',
            stop_reason: callTool ? 'tool_use' : 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 4, output_tokens: 2 },
            content: callTool
              ? [
                  thinking,
                  {
                    type: 'tool_use',
                    id: `toolu_stub_${requestBodies.length}`,
                    name: toolName,
                    input: {},
                  },
                ]
              : [thinking, { type: 'text', text: 'done' }],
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

  const expectNoVendorOptions = (body: unknown) => {
    expect(JSON.stringify(body)).not.toContain('"providerOptions"');
  };

  const downloadText = async (fileId: string): Promise<string> => {
    const download = await authenticatedTestClient(token)
      .get(`/api/v1/files/${fileId}/download`)
      .buffer(true)
      .parse((response, callback) => {
        let text = '';
        response.on('data', (chunk: Buffer) => {
          text += chunk.toString('utf8');
        });
        response.on('end', () => {
          callback(null, text);
        });
      });
    expect(download.status).toBe(200);
    return download.body;
  };

  beforeAll(async () => {
    requestBodies = [];
    const stubBaseUrl = await startStubServer();

    await testClient
      .post('/api/v1/users/bootstrap')
      .send({ username: 'vendoroptsadmin', password: 'supersecret' });
    token = await loginAs('vendoroptsadmin', 'supersecret');

    const projectRes = await authenticatedTestClient(token)
      .post('/api/v1/projects')
      .send({ name: 'Vendor Options Project' });
    projectId = projectRes.body.id;

    const secretRes = await authenticatedTestClient(token)
      .post('/api/v1/secrets')
      .send({ project_id: projectId, name: 'Vendor Options Key', value: 'sk' });

    const aiProviderRes = await authenticatedTestClient(token)
      .post('/api/v1/ai-providers')
      .send({
        project_id: projectId,
        name: 'Stub Anthropic',
        provider: 'anthropic',
        default_model: 'claude-haiku-4-5',
        secret_id: secretRes.body.id,
        base_url: stubBaseUrl,
      });

    const toolRes = await authenticatedTestClient(token)
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: 'lookup_tool',
        type: 'http',
        description: 'Look something up',
        parameters: { type: 'object', properties: {} },
        execute: { url: 'http://127.0.0.1:1/unused', method: 'POST' },
      });

    toolId = toolRes.body.id;

    const agentRes = await authenticatedTestClient(token)
      .post('/api/v1/agents')
      .send({
        ai_provider_id: aiProviderRes.body.id,
        project_id: projectId,
        model: 'claude-haiku-4-5',
        name: 'Vendor Options Agent',
        instructions: 'Be terse.',
        prompt_caching: { enabled: true },
        tool_bindings: [{ tool_id: toolId }],
        max_steps: 5,
      });
    expect(agentRes.status).toBe(201);
    agentId = agentRes.body.id;
  });

  beforeEach(() => {
    refuseFinishedThinking = false;
    requestBodies = [];
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      stubServer.close(() => {
        return resolve();
      });
    });
  });

  describe('POST /api/v1/agents/{agent_id}/generate', () => {
    test('response_messages keep reasoning and tool calls without vendor options', async () => {
      const res = await authenticatedTestClient(token)
        .post(`/api/v1/agents/${agentId}/generate?wait=true`)
        .send({ messages: [{ role: 'user', content: 'go' }] });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('completed');
      const partTypes = (
        res.body.output.response_messages as Array<{
          content: Array<{ type: string }> | string;
        }>
      ).flatMap((message) => {
        return Array.isArray(message.content)
          ? message.content.map((part) => {
              return part.type;
            })
          : [];
      });
      expect(partTypes).toEqual(
        expect.arrayContaining(['reasoning', 'tool-call', 'text'])
      );
      expectNoVendorOptions(res.body);
    });

    test('the trace steps carry no vendor options', async () => {
      const res = await authenticatedTestClient(token)
        .post(`/api/v1/agents/${agentId}/generate?wait=true`)
        .send({ messages: [{ role: 'user', content: 'go' }] });
      expect(res.status).toBe(200);

      const files = await authenticatedTestClient(token).get(
        `/api/v1/files?project_id=${projectId}&path_prefix=/.system/traces/${res.body.trace_id}/${res.body.id}`
      );
      expect(files.body.data).toHaveLength(2);
      const steps = await Promise.all(
        files.body.data.map((file: { id: string }) => {
          return downloadText(file.id);
        })
      );
      expect(steps.join('')).toContain('"reasoning"');
      for (const step of steps) expectNoVendorOptions(step);

      const transcript = await authenticatedTestClient(token).get(
        `/api/v1/generations/${res.body.id}/transcript`
      );
      expect(transcript.status).toBe(200);
      expectNoVendorOptions(transcript.body);
    });
  });

  describe('POST /api/v1/sessions/{session_id}/generate', () => {
    const createSession = async (): Promise<string> => {
      const res = await authenticatedTestClient(token)
        .post('/api/v1/sessions')
        .send({ agent_id: agentId, name: `Vendor ${requestBodies.length}` });
      expect(res.status).toBe(201);
      return res.body.id;
    };

    const turn = async (sessionId: string) => {
      await authenticatedTestClient(token)
        .post(`/api/v1/sessions/${sessionId}/messages`)
        .send({ message: 'go' });
      const res = await authenticatedTestClient(token).post(
        `/api/v1/sessions/${sessionId}/generate?wait=true`
      );
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('completed');
      return res;
    };

    const patchAgent = async (body: Record<string, unknown>) => {
      const res = await authenticatedTestClient(token)
        .patch(`/api/v1/agents/${agentId}`)
        .send(body);
      expect(res.status).toBe(200);
    };

    afterEach(async () => {
      await patchAgent({
        instructions: 'Be terse.',
        model: 'claude-haiku-4-5',
        prompt_caching: { enabled: true },
        tool_bindings: [{ tool_id: toolId }],
        step_rules: null,
      });
    });

    test('a turn sends its own step reasoning back within its tool loop', async () => {
      const sessionId = await createSession();
      await turn(sessionId);

      expect(requestBodies).toHaveLength(2);
      expect(signaturesSent(requestBodies[1])).toEqual([
        `sig_1|${boundDigest(requestBodies[0])}`,
      ]);
    });

    test('a later turn sends the turn before it as it was cached', async () => {
      const sessionId = await createSession();
      const first = await turn(sessionId);
      const cached = requestBodies[1];

      const second = await turn(sessionId);
      const replayed = requestBodies[2];

      expect(replayed.system).toEqual(cached.system);
      expect(replayed.tools).toEqual(cached.tools);
      const cachedMessages = cached.messages as WireMessage[];
      expect(cachedMessages).toHaveLength(3);
      expect(
        unmarked((replayed.messages as WireMessage[]).slice(0, 3))
      ).toEqual(unmarked(cachedMessages));
      expect(signaturesSent(replayed)).toHaveLength(2);
      expectNoVendorOptions(first.body);
      expectNoVendorOptions(second.body);

      const transcript = await authenticatedTestClient(token).get(
        `/api/v1/generations/${second.body.generation_id}/transcript`
      );
      expect(transcript.status).toBe(200);
      expectNoVendorOptions(transcript.body);
      expect(JSON.stringify(transcript.body)).not.toContain('issued_under');
    });

    test('an agent that does not cache replays no finished reasoning', async () => {
      await patchAgent({ prompt_caching: null });
      const sessionId = await createSession();
      await turn(sessionId);
      await turn(sessionId);

      expect(signaturesSent(requestBodies[2])).toEqual([]);
    });

    test.each([
      ['instructions', { instructions: 'Be terse and polite.' }],
      ['model', { model: 'claude-sonnet-4-5' }],
      ['tools', { tool_bindings: [] }],
      ['caching', { prompt_caching: null }],
    ])(
      'a session keeps answering after its agent %s change',
      async (_field, change) => {
        const sessionId = await createSession();
        await turn(sessionId);
        requestBodies = [];
        await patchAgent(change);

        await turn(sessionId);

        // One call, so the stale reasoning never left.
        expect(signaturesSent(requestBodies[0])).toEqual([]);
        await turn(sessionId);
      }
    );

    test('a turn answers when the vendor refuses the reasoning it replays', async () => {
      const sessionId = await createSession();
      await turn(sessionId);
      requestBodies = [];
      refuseFinishedThinking = true;

      await turn(sessionId);

      expect(signaturesSent(requestBodies[0])).toHaveLength(2);
      expect(signaturesSent(requestBodies[1])).toEqual([]);
    });

    test('a step under tool_choice none answers after its turn reasoned with tools', async () => {
      await patchAgent({ step_rules: [{ step: 2, tool_choice: 'none' }] });
      const sessionId = await createSession();

      await turn(sessionId);

      expect(requestBodies).toHaveLength(2);
      expect(requestBodies[1].tools).toBeUndefined();
      expect(signaturesSent(requestBodies[1])).toEqual([]);
      expect(JSON.stringify(requestBodies[1].messages)).toContain(
        '[tool lookup_tool returned'
      );
    });

    test('a turn under tool_choice none answers after a turn that reasoned with tools', async () => {
      const sessionId = await createSession();
      await turn(sessionId);
      await patchAgent({ step_rules: [{ step: 1, tool_choice: 'none' }] });
      requestBodies = [];

      await turn(sessionId);

      expect(requestBodies).toHaveLength(1);
      expect(requestBodies[0].tools).toBeUndefined();
      expect(signaturesSent(requestBodies[0])).toEqual([]);
    });

    test('a fork keeps answering after its agent instructions change', async () => {
      const parentId = await createSession();
      await turn(parentId);
      const fork = await authenticatedTestClient(token)
        .post(`/api/v1/sessions/${parentId}/fork`)
        .send({ fork_at_position: 1 });
      expect(fork.status).toBe(201);
      await patchAgent({ instructions: 'Be terse and polite.' });

      await turn(fork.body.id);
    });
  });
});
