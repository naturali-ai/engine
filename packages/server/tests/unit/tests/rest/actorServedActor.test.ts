import crypto from 'node:crypto';

import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';

import { joinActors } from '../../fixtures/actorUnions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import {
  createTurnScript,
  startChatCompletionStub,
} from '../../fixtures/chatCompletionStub';
import { authenticatedTestClient, testClient } from '../../testClient';

const ACTOR_ACTIONS = ['actors:*'];

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Every route under an actor's id, by a call its own actor is answered 2xx. */
const ITEM_ROUTES: [Method, string, object | undefined][] = [
  ['get', '', undefined],
  ['patch', '', { name: 'renamed' }],
  ['get', '/identities', undefined],
  ['post', '/identities', { identity: 'x:served' }],
  ['get', '/tags', undefined],
  ['put', '/tags', { tier: 'gold' }],
  ['patch', '/tags', { tier: 'gold' }],
  ['delete', '/identities/x:served', undefined],
  ['delete', '', undefined],
];

const script = createTurnScript();
const stubPromise = startChatCompletionStub({ reply: script.reply });

/**
 * A request serving an actor reaches that actor's own record only
 * (`rest/v1/servedActor.ts`).
 */
describe('Actors a request serving an actor reaches', () => {
  let adminToken: string;
  let projectId: string;
  let policyId: string;
  let selfPolicyId: string;
  let other: string;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };

  const create = async (path: string, body: object): Promise<string> => {
    const res = await asAdmin()
      .post(`/api/v1/${path}`)
      .send({ project_id: projectId, ...body });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const createActor = (extra: object = {}): Promise<string> => {
    return create('actors', { name: 'person', ...extra });
  };

  const tokenOf = async (
    actorId: string,
    policy = policyId
  ): Promise<string> => {
    const res = await asAdmin()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actorId,
        audience: actorTokenAudience(),
        policy_ids: [policy],
      });
    expect(res.status).toBe(201);
    return res.body.access_token;
  };

  const call = (
    token: string,
    route: { method: Method; path: string; body: object | undefined }
  ) => {
    const request = authenticatedTestClient(token)[route.method](
      `/api/v1/actors/${route.path}`
    );
    return route.body ? request.send(route.body) : request;
  };

  const idsOf = (body: { data: { id: string }[] }): string[] => {
    return body.data.map((actor) => {
      return actor.id;
    });
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const setup = await setupProjectWithUsers({
      prefix: 'actorservedactor',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    policyId = await create('policies', {
      document: { statement: [{ effect: 'Allow', action: ACTOR_ACTIONS }] },
    });
    selfPolicyId = await create('policies', {
      document: {
        statement: [
          {
            effect: 'Allow',
            action: ACTOR_ACTIONS,
            resource: [`srn:project/${projectId}/actor/\${iam:ActorId}`],
          },
        ],
      },
    });
    other = await createActor({ external_id: 'x:other' });
  });

  afterAll(async () => {
    await (await stubPromise).close();
  });

  describe('GET /api/v1/actors', () => {
    test('lists only the served actor', async () => {
      const own = await createActor();
      const res = await authenticatedTestClient(await tokenOf(own)).get(
        '/api/v1/actors'
      );
      expect(res.status).toBe(200);
      expect(idsOf(res.body)).toEqual([own]);
    });

    test("a filter on another actor's identity finds none", async () => {
      const own = await createActor();
      const res = await authenticatedTestClient(await tokenOf(own)).get(
        '/api/v1/actors?external_id=x:other'
      );
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
    });

    test('a request serving no actor lists every one', async () => {
      const own = await createActor();
      const res = await asAdmin().get(
        `/api/v1/actors?project_id=${projectId}&limit=100`
      );
      expect(idsOf(res.body)).toEqual(expect.arrayContaining([own, other]));
    });
  });

  describe.each(ITEM_ROUTES)('%s /api/v1/actors/:actor_id%s', (...route) => {
    const [method, suffix, body] = route;

    test('another actor is 404 and stays as it was', async () => {
      const own = await createActor();
      const held = await createActor();
      await asAdmin()
        .post(`/api/v1/actors/${held}/identities`)
        .send({ identity: `y:${held}` });
      const before = await asAdmin().get(`/api/v1/actors/${held}`);

      const res = await call(await tokenOf(own), {
        method,
        path: `${held}${suffix.replace('x:served', `y:${held}`)}`,
        body,
      });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
      const after = await asAdmin().get(`/api/v1/actors/${held}`);
      expect(after.body).toEqual(before.body);
    });

    test('another actor is 404 to a policy naming the served one only', async () => {
      const own = await createActor();
      const res = await call(await tokenOf(own, selfPolicyId), {
        method,
        path: `${other}${suffix}`,
        body,
      });
      expect(res.status).toBe(404);
    });

    test('its own is served', async () => {
      const own = await createActor({
        external_id: `x:${crypto.randomUUID()}`,
      });
      const identity = `x:${crypto.randomUUID()}`;
      const linked = await asAdmin()
        .post(`/api/v1/actors/${own}/identities`)
        .send({ identity });
      expect(linked.status).toBe(201);
      const res = await call(await tokenOf(own), {
        method,
        path: `${own}${suffix.replace('x:served', identity)}`,
        body: suffix === '/identities' && body ? { identity } : body,
      });
      expect([200, 201, 204]).toContain(res.status);
    });

    test('401 without a credential', async () => {
      const res = await testClient[method](
        `/api/v1/actors/${other}${suffix}`
      ).send(body);
      expect(res.status).toBe(401);
    });
  });

  test('an id joined into the served actor names it', async () => {
    const own = await createActor();
    const joined = await createActor();
    await joinActors({ from: joined, into: own, shape: 'accounts' });
    const token = await tokenOf(own);
    const read = await authenticatedTestClient(token).get(
      `/api/v1/actors/${joined}`
    );
    expect(read.status).toBe(200);
    expect(read.body.id).toBe(own);
    const removed = await authenticatedTestClient(token).delete(
      `/api/v1/actors/${joined}`
    );
    expect(removed.status).toBe(409);
    expect(removed.body.error.code).toBe('ACTOR_JOINED');
  });

  test("an id joined into another actor is 404, leaving that actor's id unsaid", async () => {
    const own = await createActor();
    const joined = await createActor();
    const into = await createActor();
    await joinActors({ from: joined, into, shape: 'accounts' });
    const res = await authenticatedTestClient(await tokenOf(own)).get(
      `/api/v1/actors/${joined}`
    );
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(into);
  });

  test("a session turn's builtin calls create an actor and list its own only", async () => {
    const own = await createActor();
    const toolId = await create('tools', {
      name: 'people',
      type: 'builtin',
      actions: ['create-actor', 'list-actors'],
    });
    const providerId = await create('ai-providers', {
      name: 'served-actor-stub',
      provider: 'ollama',
      default_model: 'stub-model',
      base_url: (await stubPromise).baseUrl,
    });
    const agentId = await create('agents', {
      ai_provider_id: providerId,
      name: 'served-actor-agent',
      max_steps: 4,
      tool_bindings: [{ tool_id: toolId }],
    });
    const session = await asAdmin()
      .post('/api/v1/sessions')
      .send({ agent_id: agentId, actor_id: own });
    expect(session.status).toBe(201);
    const sessionId = session.body.id;
    const contact = `contact-${crypto.randomUUID()}`;
    const marker = script.arm([
      { name: 'people_create-actor', arguments: { name: contact } },
      { name: 'people_list-actors', arguments: {} },
    ]);
    await asAdmin()
      .post(`/api/v1/sessions/${sessionId}/messages`)
      .send({ message: `Register them. ${marker}` });
    const turn = await asAdmin().post(
      `/api/v1/sessions/${sessionId}/generate?wait=true`
    );
    expect(turn.status).toBe(200);

    expect(await db.Actor.count({ where: { name: contact } })).toBe(1);
    const { requests } = await stubPromise;
    const answered = JSON.stringify(requests.at(-1)?.messages);
    expect(answered).toContain(own);
    expect(answered).toContain('next_cursor');
    expect(answered).not.toContain(other);
  });
});
