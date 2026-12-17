import crypto from 'node:crypto';

import { db } from '../../../../src/db';
import {
  createProjectPolicy,
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import {
  type CodeReceiver,
  DELIVERY_SECRET,
  startCodeReceiver,
} from '../../fixtures/codeReceiver';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * `create_actor: false` on send and verify signs in only an address an actor
 * already holds; redeem spends a code for its actor alone, minting no token.
 */

const AUDIENCE = 'https://app.example.com';
const DELIVERY_URL_ENV = 'NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_URL';
const DELIVERY_SECRET_ENV =
  'NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_SECRET';
const SAVED_ENV = [
  'ACTOR_TOKEN_AUDIENCE',
  DELIVERY_URL_ENV,
  DELIVERY_SECRET_ENV,
  'TOOL_ASSERTION_PRIVATE_KEY',
].map((name) => {
  return [name, process.env[name]] as const;
});

describe('Actor auth without creating an actor', () => {
  let receiver: CodeReceiver;
  let setup: Awaited<ReturnType<typeof setupProjectWithUsers>>;
  let tokenPolicy: string;
  let linkPolicy: string;
  let privateKeyPem: string;

  const api = (token = setup.userToken) => {
    return authenticatedTestClient(token);
  };

  const address = () => {
    return `person-${crypto.randomUUID()}@example.com`;
  };

  const send = (body: Record<string, unknown>, token = setup.userToken) => {
    return api(token)
      .post('/api/v1/actor-auth/code')
      .send({ project_id: setup.projectId, ...body });
  };

  const verify = (body: Record<string, unknown>, token = setup.userToken) => {
    return api(token)
      .post('/api/v1/actor-auth/code/verify')
      .send({
        project_id: setup.projectId,
        audience: AUDIENCE,
        policy_ids: [tokenPolicy],
        ...body,
      });
  };

  const redeem = (body: Record<string, unknown>, token = setup.userToken) => {
    return api(token)
      .post('/api/v1/actor-auth/code/redeem')
      .send({ project_id: setup.projectId, ...body });
  };

  /** Sends a code to `email` and answers the code the receiver got. */
  const codeFor = async (email: string): Promise<string> => {
    const res = await send({ email });
    expect(res.status).toBe(204);
    const delivery = receiver.lastFor(email);
    if (!delivery) throw new Error(`no delivery for ${email}`);
    return delivery.body.code;
  };

  /** An actor holding the identity `email:<email>`, answered by id. */
  const actorFor = async (email: string): Promise<string> => {
    const res = await api()
      .post('/api/v1/actors')
      .send({
        project_id: setup.projectId,
        name: email,
        external_id: `email:${email}`,
      });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const liveCodes = (email: string) => {
    return db.ActorSignInCode.count({ where: { email } });
  };

  const actorsHolding = async (email: string) => {
    const res = await api()
      .get('/api/v1/actors')
      .query({ project_id: setup.projectId, external_id: `email:${email}` });
    return res.body.data as Array<{ id: string; tags?: object }>;
  };

  const principalWith = (actions: string[]) => {
    return createScopedPrincipal({
      adminToken: setup.adminToken,
      projectId: setup.projectId,
      username: `actorauth-ca-${crypto.randomUUID()}`,
      actions,
    });
  };

  beforeAll(async () => {
    privateKeyPem = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    receiver = await startCodeReceiver();
    setup = await setupProjectWithUsers({
      prefix: 'actorauthca',
      policyActions: ['actor-auth:*', 'actors:*'],
      createOtherProject: true,
    });
    tokenPolicy = await createProjectPolicy({
      adminToken: setup.adminToken,
      projectId: setup.projectId,
      actions: ['actors:GetActor'],
    });
    linkPolicy = await createProjectPolicy({
      adminToken: setup.adminToken,
      projectId: setup.projectId,
      actions: ['actor-auth:SendActorLinkCode', 'actors:GetActor'],
    });
  });

  beforeEach(() => {
    process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
    process.env.TOOL_ASSERTION_PRIVATE_KEY = privateKeyPem;
    process.env[DELIVERY_URL_ENV] = receiver.url;
    process.env[DELIVERY_SECRET_ENV] = DELIVERY_SECRET;
    receiver.state.status = 200;
  });

  afterAll(async () => {
    for (const [name, value] of SAVED_ENV) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await receiver.close();
  });

  describe('POST /api/v1/actor-auth/code with create_actor: false', () => {
    test('an address no actor holds answers 204 and delivers nothing', async () => {
      const email = address();

      const res = await send({ email, create_actor: false });

      expect(res.status).toBe(204);
      expect(receiver.lastFor(email)).toBeUndefined();
      expect(await liveCodes(email)).toBe(0);
    });

    test("an actor's address gets its code", async () => {
      const email = address();
      await actorFor(email);

      const res = await send({ email, create_actor: false });

      expect(res.status).toBe(204);
      expect(receiver.lastFor(email)?.body.code).toMatch(/^\d{6}$/);
    });

    test('an unknown address still counts against its limit', async () => {
      const email = address();
      await send({ email, create_actor: false });

      const res = await send({ email, create_actor: false });

      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe('ACTOR_SIGN_IN_CODE_ADDRESS_LIMIT');
    });

    test('a non-boolean create_actor is 400', async () => {
      const res = await send({ email: address(), create_actor: 'no' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('POST /api/v1/actor-auth/code/verify with create_actor: false', () => {
    test('signs in the actor holding the address', async () => {
      const email = address();
      const actorId = await actorFor(email);
      const code = await codeFor(email);

      const res = await verify({ email, code, create_actor: false });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ actor_id: actorId, created: false });
    });

    test('an address no actor holds is refused and its code stays unspent', async () => {
      const email = address();
      const code = await codeFor(email);

      const res = await verify({ email, code, create_actor: false });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ACTOR_SIGN_IN_IDENTITY_UNKNOWN');
      expect(await actorsHolding(email)).toEqual([]);
      expect(await liveCodes(email)).toBe(1);
      const created = await verify({ email, code });
      expect(created.status).toBe(201);
      expect(created.body.created).toBe(true);
    });

    test('needs no actors:CreateActor', async () => {
      const email = address();
      await actorFor(email);
      const code = await codeFor(email);
      const token = await principalWith([
        'actor-auth:VerifyActorSignInCode',
        'actors:CreateActorToken',
        'actors:GetActor',
      ]);

      const withCreate = await verify({ email, code }, token);
      const without = await verify({ email, code, create_actor: false }, token);

      expect(withCreate.status).toBe(403);
      expect(without.status).toBe(201);
    });
  });

  describe('POST /api/v1/actor-auth/code/redeem', () => {
    test('spends the code and answers the actor, creating it, with no token', async () => {
      const email = address();
      const code = await codeFor(email);

      const res = await redeem({ email, code });

      expect(res.status).toBe(200);
      const [actor] = await actorsHolding(email);
      expect(res.body).toEqual({ actor_id: actor!.id, created: true });
      expect(await liveCodes(email)).toBe(0);
      const again = await redeem({ email, code });
      expect(again.status).toBe(401);
      expect(again.body.error.code).toBe('INVALID_TOKEN');
    });

    test("answers an existing actor's id", async () => {
      const email = address();
      const actorId = await actorFor(email);
      const code = await codeFor(email);

      const res = await redeem({ email, code, create_actor: false });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ actor_id: actorId, created: false });
    });

    test('create_actor: false refuses an unknown address and leaves the code unspent', async () => {
      const email = address();
      const code = await codeFor(email);

      const res = await redeem({ email, code, create_actor: false });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ACTOR_SIGN_IN_IDENTITY_UNKNOWN');
      expect(await liveCodes(email)).toBe(1);
    });

    test('a wrong code is refused and counts an attempt', async () => {
      const email = address();
      const code = await codeFor(email);
      const wrong = code === '000000' ? '000001' : '000000';

      const res = await redeem({ email, code: wrong });

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_TOKEN');
      const row = await db.ActorSignInCode.findOne({ where: { email } });
      expect(row?.attempts).toBe(1);
    });

    test('a link code does not redeem', async () => {
      const email = address();
      const signedIn = await verify({
        email,
        code: await codeFor(email),
        policy_ids: [linkPolicy],
      });
      expect(signedIn.status).toBe(201);
      const linkEmail = address();
      const sent = await api(signedIn.body.access_token)
        .post('/api/v1/actor-auth/link/code')
        .send({ email: linkEmail });
      expect(sent.status).toBe(204);
      const code = receiver.lastFor(linkEmail)!.body.code;

      const res = await redeem({ email: linkEmail, code });

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_TOKEN');
    });

    test('a static code redeems, and the actor it creates is tagged test', async () => {
      const email = address();
      const code = '271828';
      const declared = await api()
        .post('/api/v1/actor-auth/static-codes')
        .send({ project_id: setup.projectId, email, code });
      expect(declared.status).toBe(201);
      expect((await send({ email })).status).toBe(204);

      const res = await redeem({ email, code });

      expect(res.status).toBe(200);
      expect(res.body.created).toBe(true);
      const actor = await api().get(`/api/v1/actors/${res.body.actor_id}`);
      expect(actor.body.tags).toEqual({ test: 'true' });
    });

    test('needs actor-auth:RedeemActorSignInCode', async () => {
      const email = address();
      await actorFor(email);
      const code = await codeFor(email);
      const token = await principalWith([
        'actor-auth:VerifyActorSignInCode',
        'actors:*',
      ]);

      const res = await redeem({ email, code }, token);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
      expect(await liveCodes(email)).toBe(1);
    });

    test('needs actors:CreateActor only when it creates', async () => {
      const email = address();
      await actorFor(email);
      const code = await codeFor(email);
      const token = await principalWith(['actor-auth:RedeemActorSignInCode']);

      const withCreate = await redeem({ email, code }, token);
      const without = await redeem({ email, code, create_actor: false }, token);

      expect(withCreate.status).toBe(403);
      expect(without.status).toBe(200);
    });

    test('is 401 without credentials', async () => {
      const res = await testClient
        .post('/api/v1/actor-auth/code/redeem')
        .send({ project_id: setup.projectId, email: address(), code: '1' });

      expect(res.status).toBe(401);
    });

    test('a missing code is 400', async () => {
      const res = await redeem({ email: address() });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });
});
