import crypto from 'node:crypto';

import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { createProjectPolicy } from '../../fixtures/bootstrap';
import { startFakeOauthProvider } from '../../fixtures/fakeOauthProvider';
import { proposeCalls } from '../../fixtures/scriptedModel';
import { authenticatedTestClient, testClient } from '../../testClient';

type Provider = Awaited<ReturnType<typeof startFakeOauthProvider>>;

/**
 * Work a request serving an actor starts runs for that actor
 * (`lib/servedActorNaming.ts`): naming another is refused before anything
 * runs, so no tool calls a provider with another person's OAuth connection.
 */
describe('The actor a request serving one names for work', () => {
  let turn: AgentToolTurn;
  let provider: Provider;
  let clientId: string;
  let toolId: string;
  let toolRunId: string;
  let loopId: string;
  let actorA: string;
  let actorB: string;
  let bearerA: string;
  let bearerB: string;
  let actorToken: string;
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;

  const asActor = () => {
    return authenticatedTestClient(actorToken);
  };

  const created = async (
    route: string,
    body: object
  ): Promise<{ id: string } & Record<string, string>> => {
    const res = await turn.api().post(`/api/v1/${route}`).send(body);
    expect(res.status).toBe(201);
    return res.body;
  };

  const createActor = async (): Promise<string> => {
    const { id } = await created('actors', {
      project_id: turn.projectId,
      name: turn.unique('actor'),
    });
    return id;
  };

  /** An actor whose id leads to actor A. */
  const joinedIntoA = async (): Promise<string> => {
    const joined = await createActor();
    const own = await db.Actor.findOne({ where: { publicId: actorA } });
    await db.Actor.update(
      { mergedIntoId: own!.id },
      { where: { publicId: joined } }
    );
    return joined;
  };

  /** Connects the actor and answers the bearer its connection sends. */
  const connect = async (actorId: string): Promise<string> => {
    const started = await created('oauth-connections', {
      oauth_client_id: clientId,
      actor_id: actorId,
    });
    const state = new URL(started.authorize_url).searchParams.get('state');
    const done = await testClient
      .get('/api/v1/oauth-connections/callback')
      .query({ code: 'good-code', state });
    expect(done.status).toBe(200);
    return `Bearer access-${provider.state.issued}`;
  };

  /** What `run` answers, beside the bearers the provider was sent by it. */
  const bearersSentBy = async <T>(
    run: () => Promise<T>
  ): Promise<{ res: T; sent: (string | null)[] }> => {
    const before = provider.state.apiAuthorizations.length;
    const res = await run();
    return { res, sent: provider.state.apiAuthorizations.slice(before) };
  };

  const callTool = (client: ReturnType<typeof asActor>, body: object) => {
    return bearersSentBy(async () => {
      return client.post(`/api/v1/tools/${toolId}/call`).send(body);
    });
  };

  const startRun = (client: ReturnType<typeof asActor>, body: object) => {
    return bearersSentBy(async () => {
      return client
        .post('/api/v1/orchestration-runs')
        .send({ wait: true, orchestration_id: toolRunId, ...body });
    });
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    turn = await startAgentToolTurn({ prefix: 'namedactorserved' });
    provider = await startFakeOauthProvider();
    const project = { project_id: turn.projectId };
    ({ id: clientId } = await created('oauth-clients', {
      ...project,
      name: 'fake',
      authorize_url: `${provider.url}/authorize`,
      token_url: `${provider.url}/token`,
      client_id: 'fake-client',
      scopes: ['users.read'],
      redirect_uri: 'https://app.example.com/cb',
    }));
    ({ id: toolId } = await turn.createTool({
      parameters: { type: 'object', properties: {} },
      execute: {
        url: `${provider.url}/2/users/me`,
        method: 'GET',
        auth: { type: 'oauth_connection', oauth_client_id: clientId },
      },
    }));
    ({ id: toolRunId } = await created('orchestrations', {
      ...project,
      name: 'served-tool-run',
      edges: [],
      nodes: [{ id: 'call', type: 'tool', tool_id: toolId }],
    }));
    ({ id: loopId } = await created('orchestrations', {
      ...project,
      name: 'served-loop',
      edges: [],
      nodes: [
        {
          id: 'fan',
          type: 'loop',
          orchestration_id: toolRunId,
          collection: 'state.input.items',
          item_variable: 'item',
          item_actor_id: { var: 'item.actor' },
        },
      ],
    }));
    actorA = await createActor();
    actorB = await createActor();
    bearerA = await connect(actorA);
    bearerB = await connect(actorB);

    const policyId = await createProjectPolicy({
      adminToken: turn.adminToken,
      projectId: turn.projectId,
      actions: [
        'actors:GetActor',
        'agents:*',
        'conversations:*',
        'oauth-connections:*',
        'orchestrations:*',
        'tools:CallTool',
      ],
    });
    const minted = await created('actor-tokens', {
      actor_id: actorA,
      audience: actorTokenAudience(),
      policy_ids: [policyId],
    });
    actorToken = minted.access_token;
  });

  afterAll(async () => {
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    await provider.close();
    await turn.close();
  });

  const mismatch = (res: {
    status: number;
    body: { error?: { code: string; meta?: object } };
  }) => {
    expect(res.status).toBe(400);
    expect(res.body.error?.code).toBe('ACTOR_MISMATCH');
    expect(res.body.error?.meta).toEqual({ actor_id: actorA });
  };

  describe('POST /api/v1/tools/:tool_id/call', () => {
    test("naming another actor never sends that actor's token", async () => {
      const { res, sent } = await callTool(asActor(), { actor_id: actorB });
      expect(sent).toEqual([]);
      mismatch(res);
    });

    test('an id that names nothing is refused as another actor is', async () => {
      const { res } = await callTool(asActor(), {
        actor_id: 'actor_doesnotexist0',
      });
      mismatch(res);
    });

    test.each<[string, () => object]>([
      [
        'its own actor',
        () => {
          return { actor_id: actorA };
        },
      ],
      [
        'no actor',
        () => {
          return {};
        },
      ],
    ])("naming %s sends the served actor's token", async (_label, body) => {
      const { res, sent } = await callTool(asActor(), body());
      expect(res.status).toBe(200);
      expect(sent).toEqual([bearerA]);
    });

    test('an id leading to the served actor names it', async () => {
      const joined = await joinedIntoA();
      const { res, sent } = await callTool(asActor(), { actor_id: joined });
      expect(res.status).toBe(200);
      expect(sent).toEqual([bearerA]);
    });

    test('a project credential names any actor, and naming none has none', async () => {
      const named = await callTool(turn.api(), { actor_id: actorB });
      expect(named.res.status).toBe(200);
      expect(named.sent).toEqual([bearerB]);
      const unnamed = await callTool(turn.api(), {});
      expect(unnamed.res.status).toBe(502);
      expect(unnamed.sent).toEqual([]);
    });
  });

  describe('POST /api/v1/orchestration-runs', () => {
    test("naming another actor never sends that actor's token", async () => {
      const { res, sent } = await startRun(asActor(), { actor_id: actorB });
      expect(sent).toEqual([]);
      mismatch(res);
    });

    test("a tool node of a run naming no actor sends the served actor's token", async () => {
      const { res, sent } = await startRun(asActor(), {});
      expect(res.body.status).toBe('completed');
      expect(sent).toEqual([bearerA]);
    });

    test('a loop item of its input naming another actor fails the run', async () => {
      const { res, sent } = await startRun(asActor(), {
        orchestration_id: loopId,
        input: { items: [{ actor: actorB }] },
      });
      expect(sent).toEqual([]);
      expect(res.body.status).toBe('failed');
      expect(res.body.error.code).toBe('ACTOR_MISMATCH');
    });

    test('loop items naming the served actor or none serve it', async () => {
      const { res, sent } = await startRun(asActor(), {
        orchestration_id: loopId,
        input: { items: [{ actor: actorA }, {}] },
      });
      expect(res.body.status).toBe('completed');
      expect(sent).toEqual([bearerA, bearerA]);
    });

    test('a project credential fans a loop out over actors', async () => {
      const { res, sent } = await startRun(turn.api(), {
        orchestration_id: loopId,
        actor_id: actorA,
        input: { items: [{ actor: actorB }, {}] },
      });
      expect(res.body.status).toBe('completed');
      expect([...sent].sort()).toEqual([bearerA, bearerB].sort());
    });
  });

  describe('POST /api/v1/conversations/:conversation_id/messages', () => {
    let route: string;

    beforeEach(async () => {
      const { id } = await created('conversations', {
        project_id: turn.projectId,
        actor_id: actorA,
      });
      route = `/api/v1/conversations/${id}/messages`;
    });

    const write = (client: ReturnType<typeof asActor>, author: object) => {
      return client
        .post(route)
        .send({ role: 'user', message: 'I agree', ...author });
    };

    const authors = async (): Promise<(string | null)[]> => {
      const res = await turn.api().get(route);
      expect(res.status).toBe(200);
      return res.body.data.map((message: { actor_id: string | null }) => {
        return message.actor_id;
      });
    };

    test('naming another actor as the author stores nothing', async () => {
      const res = await write(asActor(), { actor_id: actorB });
      expect(await authors()).toEqual([]);
      mismatch(res);
    });

    test('naming the served actor, an id leading to it or nobody stores it', async () => {
      for (const author of [
        { actor_id: actorA },
        { actor_id: await joinedIntoA() },
        { actor_id: null },
        {},
      ]) {
        const res = await write(asActor(), author);
        expect(res.status).toBe(201);
      }
      expect(await authors()).toEqual([actorA, actorA, null, null]);
    });

    test('a project credential names any author', async () => {
      const res = await write(turn.api(), { actor_id: actorB });
      expect(res.status).toBe(201);
      expect(await authors()).toEqual([actorB]);
    });
  });

  describe('a session', () => {
    let connectedAgent: string;
    let toolName: string;

    const openSession = async (agentId: string): Promise<string> => {
      const { id } = await created('sessions', {
        agent_id: agentId,
        actor_id: actorA,
      });
      return id;
    };

    beforeAll(async () => {
      const tool = await turn.createTool({
        parameters: { type: 'object', properties: {} },
        execute: {
          url: `${provider.url}/2/users/me`,
          method: 'GET',
          auth: { type: 'oauth_connection', oauth_client_id: clientId },
        },
      });
      toolName = tool.name;
      connectedAgent = await turn.createAgent({
        tool_bindings: [{ tool_id: tool.id }],
      });
    });

    const say = (args: {
      client: ReturnType<typeof asActor>;
      session: string;
      body?: object;
    }) => {
      return args.client
        .post(`/api/v1/sessions/${args.session}/messages`)
        .send({
          message: proposeCalls([{ name: toolName, args: {} }]).content,
          ...args.body,
        });
    };

    test("a message naming another actor as its author never sends that actor's token", async () => {
      const agentId = await turn.createAgent({
        tool_bindings: [{ tool_id: toolId }],
      });
      const { id: session } = await created('sessions', {
        agent_id: agentId,
        actor_id: actorA,
        auto_generate: true,
      });
      const { res, sent } = await bearersSentBy(async () => {
        return say({
          client: asActor(),
          session,
          body: { actor_id: actorB },
        });
      });
      expect(sent).toEqual([]);
      mismatch(res);
    });

    test("a turn calls the provider with its own actor's token", async () => {
      const session = await openSession(connectedAgent);
      const { sent } = await bearersSentBy(async () => {
        const said = await say({ client: asActor(), session });
        expect(said.status).toBe(201);
        const res = await asActor().post(
          `/api/v1/sessions/${session}/generate?wait=true`
        );
        expect(res.status).toBe(200);
      });
      expect(sent).toEqual([bearerA]);
    });

    describe("a turn's builtin call", () => {
      let builtinAgent: string;
      let builtinName: string;

      beforeAll(async () => {
        const tool = await turn.createTool({
          type: 'builtin',
          execute: undefined,
          parameters: undefined,
          actions: ['call-tool', 'start-orchestration-run'],
        });
        builtinName = tool.name;
        builtinAgent = await turn.createAgent({
          tool_bindings: [{ tool_id: tool.id }],
        });
      });

      /** A turn of actor A whose model calls `action`. */
      const inTurn = async (action: string, args: Record<string, unknown>) => {
        const session = await openSession(builtinAgent);
        return bearersSentBy(async () => {
          await created(`sessions/${session}/messages`, {
            message: proposeCalls([{ name: `${builtinName}_${action}`, args }])
              .content,
          });
          const res = await turn
            .api()
            .post(`/api/v1/sessions/${session}/generate?wait=true`);
          expect(res.status).toBe(200);
          return JSON.stringify(res.body.content);
        });
      };

      test('calls a tool for its own actor', async () => {
        const { sent } = await inTurn('call-tool', { tool_id: toolId });
        expect(sent).toEqual([bearerA]);
      });

      test('starts a run whose tool nodes serve its own actor', async () => {
        const { sent } = await inTurn('start-orchestration-run', {
          orchestration_id: toolRunId,
          wait: true,
        });
        expect(sent).toEqual([bearerA]);
      });

      test('calls a tool for no other actor', async () => {
        const { res, sent } = await inTurn('call-tool', {
          tool_id: toolId,
          actor_id: actorB,
        });
        expect(sent).toEqual([]);
        expect(res).toContain('ACTOR_MISMATCH');
      });
    });
  });
});
