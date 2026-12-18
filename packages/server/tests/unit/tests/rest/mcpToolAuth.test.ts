import crypto from 'node:crypto';

import { pendingGenerations } from 'src/lib/agentGenerationHelpers';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { startFakeOauthProvider } from '../../fixtures/fakeOauthProvider';
import { startToolTarget, type ToolTarget } from '../../fixtures/scriptedModel';
import { authenticatedTestClient, testClient } from '../../testClient';

type Provider = Awaited<ReturnType<typeof startFakeOauthProvider>>;

/**
 * An `mcp` tool with `mcp.auth` sends, on every request its transport makes,
 * the credential of the call's actor: the access token of the actor's OAuth
 * connection, or an actor token the project's issuer signs.
 */
describe('mcp tool auth', () => {
  let turn: AgentToolTurn;
  let provider: Provider;
  let elsewhere: ToolTarget;
  let clientId: string;
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;

  const mcpServer = (body: Record<string, unknown>) => {
    const result =
      body.method === 'tools/list'
        ? {
            tools: [
              {
                name: 'whoami',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          }
        : { content: [{ type: 'text', text: '{"ok":true}' }] };
    return { body: { jsonrpc: '2.0', id: body.id, result } };
  };

  const targetOrigin = () => {
    return new URL(turn.target.baseUrl).origin;
  };

  /** An mcp tool served by the target under its own path. */
  const mcpTool = async (auth: Record<string, unknown>) => {
    const name = turn.unique('mcp');
    const path = `/${name}`;
    turn.target.reply(path, mcpServer);
    const tool = await turn.createTool({
      name,
      type: 'mcp',
      execute: undefined,
      parameters: undefined,
      mcp: { url: `${turn.target.baseUrl}${path}`, auth },
    });
    return { ...tool, path };
  };

  const oauthTool = () => {
    return mcpTool({ type: 'oauth_connection', oauth_client_id: clientId });
  };

  const createActor = async (): Promise<string> => {
    const res = await turn
      .api()
      .post('/api/v1/actors')
      .send({ project_id: turn.projectId, name: turn.unique('actor') });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const connect = async (actorId: string): Promise<void> => {
    const started = await turn
      .api()
      .post('/api/v1/oauth-connections')
      .send({ oauth_client_id: clientId, actor_id: actorId });
    expect(started.status).toBe(201);
    const state = new URL(started.body.authorize_url).searchParams.get(
      'state'
    ) as string;
    const done = await testClient
      .get('/api/v1/oauth-connections/callback')
      .query({ code: 'good-code', state });
    expect(done.status).toBe(200);
  };

  const callDirect = (args: { toolId: string; actorId?: string }) => {
    return turn
      .api()
      .post(`/api/v1/tools/${args.toolId}/call`)
      .send({
        action: 'whoami',
        input: {},
        ...(args.actorId ? { actor_id: args.actorId } : {}),
      });
  };

  /** One session turn for `actorId` in which the model calls `whoami`. */
  const sessionTurn = async (args: { agentId: string; actorId: string }) => {
    const session = await turn
      .api()
      .post('/api/v1/sessions')
      .send({ agent_id: args.agentId, actor_id: args.actorId });
    expect(session.status).toBe(201);
    const message = await turn
      .api()
      .post(`/api/v1/sessions/${session.body.id}/messages`)
      .send({
        message: JSON.stringify({ calls: [{ name: 'whoami', args: {} }] }),
      });
    expect(message.status).toBe(201);
    const res = await turn
      .api()
      .post(`/api/v1/sessions/${session.body.id}/generate?wait=true`)
      .send({});
    expect(res.status).toBe(200);
    return res.body;
  };

  const authorizationsAt = (path: string) => {
    return turn.target.requestsAt(path).map((request) => {
      return {
        method: request.body.method,
        authorization: request.headers.authorization,
      };
    });
  };

  const lastSystemText = (): string => {
    const request = turn.model.requests.at(-1);
    return (request?.messages ?? [])
      .filter((message) => {
        return message.role === 'system';
      })
      .map((message) => {
        return typeof message.content === 'string'
          ? message.content
          : JSON.stringify(message.content);
      })
      .join('\n');
  };

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'mcptoolauth' });
    provider = await startFakeOauthProvider();
    elsewhere = await startToolTarget();

    const secret = await turn
      .api()
      .post('/api/v1/secrets')
      .send({ project_id: turn.projectId, name: 'cs', value: 'shh' });
    const client = await turn
      .api()
      .post('/api/v1/oauth-clients')
      .send({
        project_id: turn.projectId,
        name: 'fake',
        authorize_url: `${provider.url}/authorize`,
        token_url: `${provider.url}/token`,
        client_id: 'fake-client',
        client_secret: `{{secret:${secret.body.id}}}`,
        scopes: ['users.read'],
        redirect_uri: 'https://app.example.com/cb',
      });
    expect(client.status).toBe(201);
    clientId = client.body.id;
  });

  beforeEach(() => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    provider.state.expiresIn = 7200;
    turn.target.reset();
    elsewhere.reset();
  });

  afterAll(async () => {
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    await elsewhere.close();
    await provider.close();
    await turn.close();
  });

  describe('POST /api/v1/tools', () => {
    const create = (mcp: Record<string, unknown>) => {
      return turn
        .api()
        .post('/api/v1/tools')
        .send({
          project_id: turn.projectId,
          name: turn.unique('bad'),
          type: 'mcp',
          mcp,
        });
    };

    test('stores mcp.auth and reads it back', async () => {
      const tool = await oauthTool();

      const res = await turn.api().get(`/api/v1/tools/${tool.id}`);

      expect(res.status).toBe(200);
      expect(res.body.mcp.auth).toEqual({
        type: 'oauth_connection',
        oauth_client_id: clientId,
      });
    });

    test('oauth_connection without oauth_client_id is 400', async () => {
      const res = await create({
        url: `${turn.target.baseUrl}/x`,
        auth: { type: 'oauth_connection' },
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.message).toContain('mcp.auth.oauth_client_id');
    });

    test('actor_token whose audience is not the origin of mcp.url is 400', async () => {
      const res = await create({
        url: `${turn.target.baseUrl}/x`,
        auth: { type: 'actor_token', audience: 'https://other.example.com' },
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.message).toContain('mcp.auth.audience');
    });

    test('a type an mcp tool does not take is 400', async () => {
      const res = await create({
        url: `${turn.target.baseUrl}/x`,
        auth: { type: 'caller_token' },
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('POST /api/v1/tools/:tool_id/call', () => {
    test("every request carries the actor's connection token", async () => {
      const tool = await oauthTool();
      const actorId = await createActor();
      await connect(actorId);
      const issued = provider.state.issued;

      const res = await callDirect({ toolId: tool.id, actorId });

      expect(res.status).toBe(200);
      const sent = authorizationsAt(tool.path);
      expect(
        sent.map(({ method }) => {
          return method;
        })
      ).toContain('tools/call');
      for (const request of sent) {
        expect(request.authorization).toBe(`Bearer access-${issued}`);
      }
    });

    test('an actor with no connection is 409 OAUTH_CONNECTION_REQUIRED and nothing is sent', async () => {
      const tool = await oauthTool();
      const actorId = await createActor();

      const res = await callDirect({ toolId: tool.id, actorId });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('OAUTH_CONNECTION_REQUIRED');
      expect(turn.target.requestsAt(tool.path)).toEqual([]);
    });

    test('a call with no actor is TOOL_AUTH_FAILED', async () => {
      const tool = await oauthTool();

      const res = await callDirect({ toolId: tool.id });

      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('TOOL_AUTH_FAILED');
      expect(turn.target.requestsAt(tool.path)).toEqual([]);
    });

    test('actor_token sends a token for the actor whose aud is the server origin', async () => {
      const tool = await mcpTool({
        type: 'actor_token',
        audience: targetOrigin(),
      });
      const actorId = await createActor();

      const res = await callDirect({ toolId: tool.id, actorId });

      expect(res.status).toBe(200);
      const [first] = authorizationsAt(tool.path);
      const token = String(first.authorization).replace(/^Bearer /, '');
      const claims = JSON.parse(
        Buffer.from(token.split('.')[1], 'base64url').toString('utf-8')
      );
      expect(claims).toMatchObject({ sub: actorId, aud: targetOrigin() });
    });

    test('the credential is not sent to another origin on a redirect', async () => {
      elsewhere.reply('/landing', mcpServer);
      const name = turn.unique('mcp');
      turn.target.reply(`/${name}`, {
        status: 307,
        headers: { Location: `${elsewhere.baseUrl}/landing` },
      });
      const tool = await turn.createTool({
        name,
        type: 'mcp',
        execute: undefined,
        parameters: undefined,
        mcp: {
          url: `${turn.target.baseUrl}/${name}`,
          auth: { type: 'oauth_connection', oauth_client_id: clientId },
        },
      });
      const actorId = await createActor();
      await connect(actorId);

      await callDirect({ toolId: tool.id, actorId });

      const landed = elsewhere.requestsAt('/landing');
      expect(landed.length).toBeGreaterThan(0);
      for (const request of landed) {
        expect(request.headers.authorization).toBeUndefined();
      }
    });
  });

  describe('POST /api/v1/sessions/:session_id/generate', () => {
    test("the agent lists and calls the server with the actor's token", async () => {
      const tool = await oauthTool();
      const agentId = await turn.createAgent({
        tool_bindings: [{ tool_id: tool.id }],
      });
      const actorId = await createActor();
      await connect(actorId);
      const issued = provider.state.issued;

      const body = await sessionTurn({ agentId, actorId });

      expect(body.status).toBe('completed');
      const sent = authorizationsAt(tool.path);
      expect(
        sent.map(({ method }) => {
          return method;
        })
      ).toEqual(expect.arrayContaining(['tools/list', 'tools/call']));
      for (const request of sent) {
        expect(request.authorization).toBe(`Bearer access-${issued}`);
      }
    });

    test('an actor with no connection is told to connect the account for that tool', async () => {
      const tool = await oauthTool();
      const agentId = await turn.createAgent({
        tool_bindings: [{ tool_id: tool.id }],
      });
      const actorId = await createActor();

      const body = await sessionTurn({ agentId, actorId });

      expect(body.status).toBe('completed');
      expect(turn.target.requestsAt(tool.path)).toEqual([]);
      const system = lastSystemText();
      expect(system).toContain(tool.name);
      expect(system).toContain('connect their account');
      expect(system).not.toContain(clientId);
    });
  });

  describe('a server that answers tools/list with 401', () => {
    const CONNECT = 'connect their account';
    const unavailableLine = (name: string) => {
      return `unavailable for this turn and cannot be called: ${name}.`;
    };

    /** An mcp tool whose server refuses every request with `status`. */
    const refusingTool = async (args: {
      status: number;
      auth?: Record<string, unknown>;
    }) => {
      const name = turn.unique('refusing');
      turn.target.reply(`/${name}`, {
        status: args.status,
        body: { error: 'invalid_token' },
      });
      return turn.createTool({
        name,
        type: 'mcp',
        execute: undefined,
        parameters: undefined,
        mcp: {
          url: `${turn.target.baseUrl}/${name}`,
          ...(args.auth ? { auth: args.auth } : {}),
        },
      });
    };

    const actorTokenAuth = () => {
      return { type: 'actor_token', audience: targetOrigin() };
    };

    const agentWith = (toolIds: string[]) => {
      return turn.createAgent({
        tool_bindings: toolIds.map((toolId) => {
          return { tool_id: toolId };
        }),
      });
    };

    /** A session for `actorId` that answers each message itself. */
    const autoSession = async (args: { agentId: string; actorId: string }) => {
      const session = await turn.api().post('/api/v1/sessions').send({
        agent_id: args.agentId,
        actor_id: args.actorId,
        auto_generate: true,
      });
      expect(session.status).toBe(201);
      return session.body.id as string;
    };

    describe('POST /api/v1/sessions/:session_id/generate', () => {
      test('a tool with mcp.auth tells the person to connect their account', async () => {
        const tool = await refusingTool({
          status: 401,
          auth: actorTokenAuth(),
        });
        const agentId = await agentWith([tool.id]);

        const body = await sessionTurn({
          agentId,
          actorId: await createActor(),
        });

        expect(body.status).toBe('completed');
        const system = lastSystemText();
        expect(system).toContain(CONNECT);
        expect(system).toContain(tool.name);
        expect(system).not.toContain(unavailableLine(tool.name));
      });

      test('a tool without mcp.auth is reported unavailable', async () => {
        const tool = await refusingTool({ status: 401 });
        const agentId = await agentWith([tool.id]);

        const body = await sessionTurn({
          agentId,
          actorId: await createActor(),
        });

        expect(body.status).toBe('completed');
        const system = lastSystemText();
        expect(system).toContain(unavailableLine(tool.name));
        expect(system).not.toContain(CONNECT);
      });

      test('a 403 from a tool with mcp.auth is reported unavailable', async () => {
        const tool = await refusingTool({
          status: 403,
          auth: actorTokenAuth(),
        });
        const agentId = await agentWith([tool.id]);

        const body = await sessionTurn({
          agentId,
          actorId: await createActor(),
        });

        expect(body.status).toBe('completed');
        const system = lastSystemText();
        expect(system).toContain(unavailableLine(tool.name));
        expect(system).not.toContain(CONNECT);
      });

      test('connection_notice false keeps only the unavailable note', async () => {
        const tool = await refusingTool({
          status: 401,
          auth: actorTokenAuth(),
        });
        const agentId = await agentWith([tool.id]);
        const session = await turn
          .api()
          .post('/api/v1/sessions')
          .send({ agent_id: agentId, actor_id: await createActor() });
        await turn
          .api()
          .post(`/api/v1/sessions/${session.body.id}/messages`)
          .send({ message: JSON.stringify({ reply: 'hi' }) });

        const res = await turn
          .api()
          .post(`/api/v1/sessions/${session.body.id}/generate?wait=true`)
          .send({ connection_notice: false });

        expect(res.status).toBe(200);
        const system = lastSystemText();
        expect(system).toContain(unavailableLine(tool.name));
        expect(system).not.toContain(CONNECT);
      });
    });

    describe('POST /api/v1/sessions/:session_id/messages', () => {
      test('connection_notice false keeps only the unavailable note', async () => {
        const tool = await refusingTool({
          status: 401,
          auth: actorTokenAuth(),
        });
        const agentId = await agentWith([tool.id]);
        const sessionId = await autoSession({
          agentId,
          actorId: await createActor(),
        });

        const res = await turn
          .api()
          .post(`/api/v1/sessions/${sessionId}/messages`)
          .send({
            message: JSON.stringify({ reply: 'hi' }),
            connection_notice: false,
          });

        expect(res.status).toBe(201);
        expect(res.body.status).toBe('completed');
        const system = lastSystemText();
        expect(system).toContain(unavailableLine(tool.name));
        expect(system).not.toContain(CONNECT);
      });

      test('connection_notice defaults to true', async () => {
        const tool = await refusingTool({
          status: 401,
          auth: actorTokenAuth(),
        });
        const agentId = await agentWith([tool.id]);
        const sessionId = await autoSession({
          agentId,
          actorId: await createActor(),
        });

        const res = await turn
          .api()
          .post(`/api/v1/sessions/${sessionId}/messages`)
          .send({ message: JSON.stringify({ reply: 'hi' }) });

        expect(res.status).toBe(201);
        expect(lastSystemText()).toContain(CONNECT);
      });

      test('a connection_notice that is not a boolean is 400', async () => {
        const agentId = await agentWith([]);
        const sessionId = await autoSession({
          agentId,
          actorId: await createActor(),
        });

        const res = await turn
          .api()
          .post(`/api/v1/sessions/${sessionId}/messages`)
          .send({ message: 'hi', connection_notice: 'no' });

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      });

      test('a turn resumed after a restart keeps connection_notice false', async () => {
        const tool = await refusingTool({
          status: 401,
          auth: actorTokenAuth(),
        });
        const client = await turn.createTool({
          name: turn.unique('client'),
          type: 'client',
          execute: undefined,
          parameters: { type: 'object', properties: {} },
        });
        const agentId = await agentWith([tool.id, client.id]);
        const sessionId = await autoSession({
          agentId,
          actorId: await createActor(),
        });
        const paused = await turn
          .api()
          .post(`/api/v1/sessions/${sessionId}/messages`)
          .send({
            message: JSON.stringify({
              calls: [{ name: client.name, args: {} }],
            }),
            connection_notice: false,
          });
        expect(paused.body.status).toBe('requires_action');
        pendingGenerations.delete(paused.body.generation_id);

        const res = await turn
          .api()
          .post(`/api/v1/sessions/${sessionId}/tool-outputs`)
          .send({
            generation_id: paused.body.generation_id,
            tool_outputs: [
              {
                tool_call_id: paused.body.required_action.tool_calls[0].id,
                output: 'ok',
              },
            ],
          });

        expect(res.status).toBe(200);
        expect(res.body.status).toBe('completed');
        const system = lastSystemText();
        expect(system).toContain(unavailableLine(tool.name));
        expect(system).not.toContain(CONNECT);
      });
    });

    describe('POST /api/v1/agents/:agent_id/generate', () => {
      const AUDIENCE = 'https://api.example.com';
      const savedAudience = process.env.ACTOR_TOKEN_AUDIENCE;

      beforeAll(() => {
        process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
      });

      afterAll(() => {
        if (savedAudience === undefined) {
          delete process.env.ACTOR_TOKEN_AUDIENCE;
        } else process.env.ACTOR_TOKEN_AUDIENCE = savedAudience;
      });

      /** One turn of `agentId`, generated by an actor's own token. */
      const actorGenerates = async (args: {
        agentId: string;
        body?: Record<string, unknown>;
      }) => {
        const policyId = await turn.createPolicy({
          statement: [
            { effect: 'Allow', action: ['agents:CreateAgentGeneration'] },
          ],
        });
        const minted = await turn
          .api()
          .post('/api/v1/actor-tokens')
          .send({
            actor_id: await createActor(),
            audience: AUDIENCE,
            policy_ids: [policyId],
          });
        expect(minted.status).toBe(201);
        return authenticatedTestClient(minted.body.access_token)
          .post(`/api/v1/agents/${args.agentId}/generate?wait=true`)
          .send({
            messages: [{ role: 'user', content: '{"reply":"hi"}' }],
            ...args.body,
          });
      };

      test('a tool with mcp.auth tells the person to connect their account', async () => {
        const tool = await refusingTool({
          status: 401,
          auth: actorTokenAuth(),
        });
        const agentId = await agentWith([tool.id]);

        const res = await actorGenerates({ agentId });

        expect(res.status).toBe(200);
        expect(lastSystemText()).toContain(CONNECT);
      });

      test('connection_notice false keeps only the unavailable note', async () => {
        const tool = await refusingTool({
          status: 401,
          auth: actorTokenAuth(),
        });
        const agentId = await agentWith([tool.id]);

        const res = await actorGenerates({
          agentId,
          body: { connection_notice: false },
        });

        expect(res.status).toBe(200);
        const system = lastSystemText();
        expect(system).toContain(unavailableLine(tool.name));
        expect(system).not.toContain(CONNECT);
      });
    });
  });
});
