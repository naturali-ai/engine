import crypto from 'node:crypto';

import { db } from '../../../../src/db';
import {
  createProjectPolicy,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import {
  type CodeReceiver,
  DELIVERY_SECRET,
  startCodeReceiver,
} from '../../fixtures/codeReceiver';
import { startFakeOauthProvider } from '../../fixtures/fakeOauthProvider';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * Linking an emailed-code identity: a signed-in actor asks for a link code
 * with its own token and spends it to add `email:<address>` to itself, after
 * which an emailed-code sign-in with that address reaches the same actor.
 */

const AUDIENCE = 'https://app.example.com';
const RETURN_URL = 'https://app.example.com/signed-in';
const DELIVERY_URL_ENV = 'NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_URL';
const DELIVERY_SECRET_ENV =
  'NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_SECRET';
const SAVED_ENV = [
  DELIVERY_URL_ENV,
  DELIVERY_SECRET_ENV,
  'TOOL_ASSERTION_PRIVATE_KEY',
  'ACTOR_TOKEN_AUDIENCE',
].map((name) => {
  return [name, process.env[name]] as const;
});

type Provider = Awaited<ReturnType<typeof startFakeOauthProvider>>;

describe('Actor auth: link an emailed-code identity', () => {
  let receiver: CodeReceiver;
  let provider: Provider;
  let setup: Awaited<ReturnType<typeof setupProjectWithUsers>>;
  let xClientId: string;
  let linkPolicy: string;
  let readPolicy: string;
  let privateKeyPem: string;
  let seq = 0;

  const api = (token = setup.userToken) => {
    return authenticatedTestClient(token);
  };

  const address = () => {
    return `Person-${crypto.randomUUID()}@Example.com`;
  };

  /** Signs a new X account in and answers its actor and actor token. */
  const signInWithX = async (policyIds = [linkPolicy]) => {
    seq += 1;
    provider.state.account = {
      id: `${Date.now()}${seq}`,
      name: `Person ${seq}`,
      username: `person${seq}`,
      email: `person${seq}@example.com`,
    };
    const started = await api().post('/api/v1/oauth-connections').send({
      oauth_client_id: xClientId,
      sign_in: true,
      return_url: RETURN_URL,
    });
    expect(started.status).toBe(201);
    const state = new URL(started.body.authorize_url).searchParams.get(
      'state'
    ) as string;
    const done = await testClient
      .get('/api/v1/oauth-connections/callback')
      .query({ code: 'good-code', state });
    expect(done.status).toBe(302);
    const signInCode = new URL(done.headers.location).searchParams.get(
      'sign_in_code'
    ) as string;
    const verified = await api()
      .post('/api/v1/oauth-connections/sign-in/verify')
      .send({
        project_id: setup.projectId,
        sign_in_code: signInCode,
        audience: AUDIENCE,
        policy_ids: policyIds,
      });
    expect(verified.status).toBe(201);
    return {
      actorId: verified.body.actor_id as string,
      token: verified.body.access_token as string,
    };
  };

  const sendLink = (email: string, token: string) => {
    return api(token).post('/api/v1/actor-auth/link/code').send({ email });
  };

  const verifyLink = (email: string, code: string, token: string) => {
    return api(token)
      .post('/api/v1/actor-auth/link/verify')
      .send({ email, code });
  };

  const lastCode = (email: string): string => {
    const delivery = receiver.lastFor(email.toLowerCase());
    if (!delivery) throw new Error(`no delivery for ${email}`);
    return delivery.body.code;
  };

  const linkCodeFor = async (email: string, token: string) => {
    const res = await sendLink(email, token);
    expect(res.status).toBe(204);
    return lastCode(email);
  };

  const signInCodeFor = async (email: string) => {
    const res = await api()
      .post('/api/v1/actor-auth/code')
      .send({ project_id: setup.projectId, email });
    expect(res.status).toBe(204);
    return lastCode(email);
  };

  const signInByEmail = (email: string, code: string) => {
    return api()
      .post('/api/v1/actor-auth/code/verify')
      .send({
        project_id: setup.projectId,
        email,
        code,
        audience: AUDIENCE,
        policy_ids: [readPolicy],
      });
  };

  /** Moves the address's request history out of its cooldown window. */
  const coolDown = async (email: string) => {
    await db.ActorSignInRequest.update(
      { requestedAt: new Date(Date.now() - 2 * 60 * 1000) },
      { where: { email: email.toLowerCase() } }
    );
  };

  beforeAll(async () => {
    privateKeyPem = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    process.env.TOOL_ASSERTION_PRIVATE_KEY = privateKeyPem;
    receiver = await startCodeReceiver();
    provider = await startFakeOauthProvider();
    setup = await setupProjectWithUsers({
      prefix: 'actorauthlink',
      policyActions: [
        'actor-auth:*',
        'actors:*',
        'oauth-clients:*',
        'oauth-connections:*',
      ],
      createOtherProject: true,
    });
    const client = await api()
      .post('/api/v1/oauth-clients')
      .send({
        project_id: setup.projectId,
        name: 'sign-in',
        authorize_url: `${provider.url}/authorize`,
        token_url: `${provider.url}/token`,
        client_id: 'sign-in-client',
        scopes: ['users.read'],
        redirect_uri: 'https://app.example.com/oauth/callback',
        identity: {
          provider: 'x',
          userinfo_url: `${provider.url}/x/2/users/me`,
          id_path: 'data.id',
          name_path: 'data.name',
        },
      });
    expect(client.status).toBe(201);
    xClientId = client.body.id;
    linkPolicy = await createProjectPolicy({
      adminToken: setup.adminToken,
      projectId: setup.projectId,
      actions: [
        'actor-auth:SendActorLinkCode',
        'actor-auth:VerifyActorLinkCode',
        'actors:GetActor',
      ],
    });
    readPolicy = await createProjectPolicy({
      adminToken: setup.adminToken,
      projectId: setup.projectId,
      actions: ['actors:GetActor'],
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
    await provider.close();
  });

  test('an OAuth actor links an email, and emailed-code sign-in reaches it', async () => {
    const { actorId, token } = await signInWithX();
    const email = address();

    const code = await linkCodeFor(email, token);
    const linked = await verifyLink(email, code, token);

    expect(linked.status).toBe(201);
    expect(linked.body).toMatchObject({
      identity: `email:${email.toLowerCase()}`,
      provider: 'email',
      source: {
        type: 'caller',
        principal_type: 'actor',
        principal_id: actorId,
      },
    });
    await coolDown(email);
    const signedIn = await signInByEmail(email, await signInCodeFor(email));
    expect(signedIn.status).toBe(201);
    expect(signedIn.body).toMatchObject({ actor_id: actorId, created: false });
  });

  test('the delivery names its purpose', async () => {
    const { token } = await signInWithX();
    const email = address();

    await linkCodeFor(email, token);

    expect(receiver.lastFor(email.toLowerCase())?.body).toMatchObject({
      purpose: 'link',
    });
  });

  test('linking an address the actor already holds answers 200', async () => {
    const { token } = await signInWithX();
    const email = address();
    await verifyLink(email, await linkCodeFor(email, token), token);
    await coolDown(email);

    const again = await verifyLink(
      email,
      await linkCodeFor(email, token),
      token
    );

    expect(again.status).toBe(200);
  });

  test('an address linked to another actor is 409, naming no actor', async () => {
    const first = await signInWithX();
    const second = await signInWithX();
    const email = address();
    await verifyLink(email, await linkCodeFor(email, first.token), first.token);
    await coolDown(email);

    const res = await verifyLink(
      email,
      await linkCodeFor(email, second.token),
      second.token
    );

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IDENTITY_ALREADY_LINKED');
    expect(JSON.stringify(res.body)).not.toContain(first.actorId);
  });

  test('a wrong code is refused, and the fifth wrong guess spends it', async () => {
    const { token } = await signInWithX();
    const email = address();
    const code = await linkCodeFor(email, token);
    const wrong = code === '000000' ? '111111' : '000000';

    for (let guess = 1; guess < 5; guess += 1) {
      const res = await verifyLink(email, wrong, token);
      expect(res.body.error.code).toBe('INVALID_TOKEN');
    }
    const last = await verifyLink(email, wrong, token);

    expect(last.status).toBe(429);
    expect(last.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect((await verifyLink(email, code, token)).body.error.code).toBe(
      'INVALID_TOKEN'
    );
  });

  test('a spent link code is refused', async () => {
    const { token } = await signInWithX();
    const email = address();
    const code = await linkCodeFor(email, token);
    await verifyLink(email, code, token);

    const res = await verifyLink(email, code, token);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  test('an expired link code is refused', async () => {
    const { token } = await signInWithX();
    const email = address();
    const code = await linkCodeFor(email, token);
    await db.ActorSignInCode.update(
      { expiresAt: new Date(Date.now() - 1000) },
      { where: { email: email.toLowerCase(), purpose: 'link' } }
    );

    const res = await verifyLink(email, code, token);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('EXPIRED_TOKEN');
  });

  test('a link code does not sign in', async () => {
    const { token } = await signInWithX();
    const email = address();
    const code = await linkCodeFor(email, token);

    const res = await signInByEmail(email, code);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  test('a sign-in code does not link', async () => {
    const { token } = await signInWithX();
    const email = address();
    const code = await signInCodeFor(email);

    const res = await verifyLink(email, code, token);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  test('a link code and a sign-in code for one address live side by side', async () => {
    const { token } = await signInWithX();
    const email = address();
    const signInCode = await signInCodeFor(email);
    await coolDown(email);
    const linkCode = await linkCodeFor(email, token);

    expect((await verifyLink(email, linkCode, token)).status).toBe(201);
    expect((await signInByEmail(email, signInCode)).status).toBe(201);
  });

  test("an address's static code does not link: a link code is delivered", async () => {
    const { token } = await signInWithX();
    const email = address();
    const declared = await api()
      .post('/api/v1/actor-auth/static-codes')
      .send({ project_id: setup.projectId, email, code: '424242' });
    expect(declared.status).toBe(201);

    const code = await linkCodeFor(email, token);
    const withStatic = await verifyLink(email, '424242', token);

    expect(code).not.toBe('424242');
    expect(withStatic.status).toBe(401);
    expect((await verifyLink(email, code, token)).status).toBe(201);
  });

  test('a project credential without an actor token is refused', async () => {
    const email = address();

    const send = await api()
      .post('/api/v1/actor-auth/link/code')
      .send({ project_id: setup.projectId, email });
    const verify = await api()
      .post('/api/v1/actor-auth/link/verify')
      .send({ project_id: setup.projectId, email, code: '123456' });

    expect(send.status).toBe(403);
    expect(send.body.error.code).toBe('SERVED_ACTOR_REQUIRED');
    expect(verify.status).toBe(403);
    expect(verify.body.error.code).toBe('SERVED_ACTOR_REQUIRED');
    expect(receiver.lastFor(email.toLowerCase())).toBeUndefined();
  });

  test('an actor token without the actions is refused 403', async () => {
    const { token } = await signInWithX([readPolicy]);
    const email = address();

    const send = await sendLink(email, token);
    const verify = await verifyLink(email, '123456', token);

    expect(send.status).toBe(403);
    expect(verify.status).toBe(403);
    expect(receiver.lastFor(email.toLowerCase())).toBeUndefined();
  });

  test('401 without a credential', async () => {
    const res = await testClient
      .post('/api/v1/actor-auth/link/code')
      .send({ email: address() });

    expect(res.status).toBe(401);
  });

  test('an invalid address is 400', async () => {
    const { token } = await signInWithX();

    const res = await sendLink('not-an-address', token);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('the identity carries no code', async () => {
    const { token } = await signInWithX();
    const email = address();
    const code = await linkCodeFor(email, token);
    await verifyLink(email, code, token);

    const rows = await db.ActorIdentity.findAll({
      where: { identity: `email:${email.toLowerCase()}` },
      raw: true,
    });

    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(code);
  });
});
