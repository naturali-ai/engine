import crypto from 'node:crypto';

import { db } from 'src/db';
import { signToken } from 'src/lib/signedTokens';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { createScopedPrincipal } from '../../fixtures/bootstrap';
import {
  createTurnScript,
  startChatCompletionStub,
} from '../../fixtures/chatCompletionStub';
import {
  authenticatedTestClient,
  clientFor,
  type TestCredential,
  workAuthorityOf,
} from '../../testClient';

const HEADER = 'X-Naturali-Engine-On-Behalf-Of';
const AUDIENCE = 'https://api.example.com';
const SAVED_KEY = process.env.TOOL_ASSERTION_PRIVATE_KEY;

const script = createTurnScript();
const stubPromise = startChatCompletionStub({ reply: script.reply });

/**
 * `POST /actor-tokens` is a server's to call for a person it authenticated: a
 * request serving an actor mints none, and every other credential granted the
 * action does.
 */
describe('Who mints an actor token', () => {
  let turn: AgentToolTurn;
  let userId: string;
  let userToken: string;
  let projectKey: string;
  let mcpToolId: string;
  let mcpPath: string;
  let policyId: string;
  let actorId: string;

  const create = async (path: string, body: object): Promise<string> => {
    const res = await turn
      .api()
      .post(`/api/v1/${path}`)
      .send({ project_id: turn.projectId, ...body });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const createKey = async (body: object): Promise<string> => {
    const res = await turn
      .api()
      .post('/api/v1/api-keys')
      .send({ name: turn.unique('key'), ...body });
    expect(res.status).toBe(201);
    return res.body.key;
  };

  const iamToken = async (body: object): Promise<string> => {
    const res = await authenticatedTestClient(projectKey)
      .post('/api/v1/iam/tokens')
      .send(body);
    expect(res.status).toBe(201);
    return res.body.token;
  };

  /** The assertion a call the key makes, for `servedActorId` if given, sends. */
  const assertionFor = async (servedActorId?: string): Promise<string> => {
    const res = await authenticatedTestClient(projectKey)
      .post(`/api/v1/tools/${mcpToolId}/call`)
      .send({
        action: 'echo',
        input: {},
        ...(servedActorId ? { actor_id: servedActorId } : {}),
      });
    expect(res.status).toBe(200);
    const calls = turn.target.requestsAt(mcpPath).filter((request) => {
      return request.body.method === 'tools/call';
    });
    return calls.at(-1)?.headers['x-naturali-engine-tool-assertion'] as string;
  };

  const mintBody = () => {
    return { actor_id: actorId, audience: AUDIENCE, policy_ids: [policyId] };
  };

  const mint = (credential: TestCredential) => {
    return clientFor(credential).post('/api/v1/actor-tokens').send(mintBody());
  };

  const expectMinted = (res: {
    status: number;
    body: { actor_id: string };
  }) => {
    expect(res.status).toBe(201);
    expect(res.body.actor_id).toBe(actorId);
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    turn = await startAgentToolTurn({ prefix: 'actortokenmint' });
    mcpPath = `/${turn.unique('mcp')}`;
    turn.target.reply(mcpPath, (body) => {
      const result =
        body.method === 'tools/list'
          ? { tools: [{ name: 'echo' }] }
          : { content: [{ type: 'text', text: '{"ok":true}' }] };
      return { body: { jsonrpc: '2.0', id: body.id, result } };
    });
    const tool = await turn.createTool({
      type: 'mcp',
      execute: undefined,
      parameters: undefined,
      mcp: { url: `${turn.target.baseUrl}${mcpPath}` },
    });
    mcpToolId = tool.id;
    projectKey = await createKey({ project_id: turn.projectId });
    policyId = await create('policies', {
      document: { statement: [{ effect: 'Allow', action: ['actors:*'] }] },
    });
    actorId = await create('actors', { name: 'person' });
    userToken = await createScopedPrincipal({
      adminToken: turn.adminToken,
      projectId: turn.projectId,
      username: 'actortokenminter',
      actions: ['*'],
    });
    const user = await db.User.findOne({
      where: { username: 'actortokenminter' },
      rejectOnEmpty: true,
    });
    userId = user.publicId;
  });

  afterAll(async () => {
    if (SAVED_KEY === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = SAVED_KEY;
    await turn.close();
    await (await stubPromise).close();
  });

  describe('a request serving an actor mints none', () => {
    test('a project key sending an On-Behalf-Of assertion that serves one', async () => {
      const assertion = await assertionFor(actorId);
      const before = await db.ActorToken.count();

      const res = await authenticatedTestClient(projectKey)
        .post('/api/v1/actor-tokens')
        .set(HEADER, assertion)
        .send(mintBody());

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('CREDENTIAL_NARROWED');
      expect(await db.ActorToken.count()).toBe(before);
    });

    test("a session turn's builtin call", async () => {
      const toolId = await create('tools', {
        name: 'tokens',
        type: 'builtin',
        actions: ['create-actor-token'],
      });
      const providerId = await create('ai-providers', {
        name: 'mint-stub',
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: (await stubPromise).baseUrl,
      });
      const agentId = await create('agents', {
        ai_provider_id: providerId,
        name: 'mint-agent',
        max_steps: 2,
        tool_bindings: [{ tool_id: toolId }],
      });
      const sessionId = await create('sessions', {
        project_id: undefined,
        agent_id: agentId,
        actor_id: actorId,
      });
      const marker = script.arm([
        { name: 'tokens_create-actor-token', arguments: mintBody() },
      ]);
      const before = await db.ActorToken.count();
      await turn
        .api()
        .post(`/api/v1/sessions/${sessionId}/messages`)
        .send({ message: `Mint one. ${marker}` });

      const generated = await turn
        .api()
        .post(`/api/v1/sessions/${sessionId}/generate?wait=true`);

      expect(generated.status).toBe(200);
      const { requests } = await stubPromise;
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain(
        'CREDENTIAL_NARROWED'
      );
      expect(await db.ActorToken.count()).toBe(before);
    });
  });

  // naturali (`api/src/lib/requestRuntimeCredential.ts` in
  // `naturali-ai/naturali.ai`) sends no customer call on a bare project key:
  // refusing either shape stops every customer's server from minting.
  describe('naturali depends on it: a project key it relays as an IAM token mints', () => {
    const principal = { type: 'api_key', id: 'key_customer' };

    test('a key with no policies, on a token naming it and holding no bound', async () => {
      expectMinted(await mint(await iamToken({ principal })));
    });

    test('a key with policies, on a token naming it and bounded by policy_ids', async () => {
      expectMinted(
        await mint(await iamToken({ principal, policy_ids: [policyId] }))
      );
    });
  });

  describe('a request serving no actor mints', () => {
    test.each<[string, () => Promise<TestCredential>]>([
      [
        'a user login',
        async () => {
          return userToken;
        },
      ],
      [
        'a project key',
        async () => {
          return projectKey;
        },
      ],
      [
        'a project key narrowed by its own policies',
        () => {
          return createKey({
            project_id: turn.projectId,
            policy_ids: [policyId],
          });
        },
      ],
      [
        'an IAM token holding a policy inline',
        () => {
          return iamToken({
            policy: { statement: [{ effect: 'Allow', action: ['actors:*'] }] },
          });
        },
      ],
      [
        'an OAuth access token',
        async () => {
          return signToken({
            typ: 'oauth',
            claims: {
              publicId: userId,
              role: 'user',
              scope: `* prj:${turn.projectId}`,
              prj: turn.projectId,
            },
            expiresInSeconds: 3600,
          });
        },
      ],
      [
        'stored work',
        async () => {
          return workAuthorityOf({
            project: turn.projectId,
            user: userId,
            work: 'orn_mint',
          });
        },
      ],
    ])('%s', async (_label, credential) => {
      expectMinted(await mint(await credential()));
    });

    test('a project key sending an On-Behalf-Of assertion that serves none', async () => {
      const assertion = await assertionFor();
      expectMinted(
        await authenticatedTestClient(projectKey)
          .post('/api/v1/actor-tokens')
          .set(HEADER, assertion)
          .send(mintBody())
      );
    });
  });
});
