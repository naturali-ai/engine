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
 * Static codes: a fixed code for one address, issued by the send route in
 * place of a delivered one while it is unexpired.
 */

const AUDIENCE = 'https://app.example.com';
const DELIVERY_URL_ENV = 'NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_URL';
const DELIVERY_SECRET_ENV =
  'NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_SECRET';
const SAVED_ENV = [
  DELIVERY_URL_ENV,
  DELIVERY_SECRET_ENV,
  'TOOL_ASSERTION_PRIVATE_KEY',
].map((name) => {
  return [name, process.env[name]] as const;
});

const randomCode = (): string => {
  return crypto.randomInt(100_000, 1_000_000).toString();
};

const carries = (value: unknown, code: string): boolean => {
  return JSON.stringify(value ?? null).includes(code);
};

describe('Actor auth static codes', () => {
  let receiver: CodeReceiver;
  let setup: Awaited<ReturnType<typeof setupProjectWithUsers>>;
  let tokenPolicy: string;
  let privateKeyPem: string;

  const api = (token = setup.userToken) => {
    return authenticatedTestClient(token);
  };

  const address = () => {
    return `Reviewer-${crypto.randomUUID()}@Example.com`;
  };

  const createStatic = (
    body: Record<string, unknown>,
    token = setup.userToken
  ) => {
    return api(token)
      .post('/api/v1/actor-auth/static-codes')
      .send({ project_id: setup.projectId, ...body });
  };

  const send = (email: string) => {
    return api()
      .post('/api/v1/actor-auth/code')
      .send({ project_id: setup.projectId, email });
  };

  const verify = (email: string, code: string) => {
    return api()
      .post('/api/v1/actor-auth/code/verify')
      .send({
        project_id: setup.projectId,
        email,
        code,
        audience: AUDIENCE,
        policy_ids: [tokenPolicy],
      });
  };

  const deliveriesTo = (email: string) => {
    return receiver.state.deliveries.filter((delivery) => {
      return delivery.body.email === email.toLowerCase();
    }).length;
  };

  beforeAll(async () => {
    privateKeyPem = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    receiver = await startCodeReceiver();
    setup = await setupProjectWithUsers({
      prefix: 'actorstatic',
      policyActions: ['actor-auth:*', 'actors:*'],
      createOtherProject: true,
    });
    tokenPolicy = await createProjectPolicy({
      adminToken: setup.adminToken,
      projectId: setup.projectId,
      actions: ['actors:GetActor'],
    });
  });

  beforeEach(() => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = privateKeyPem;
    process.env[DELIVERY_URL_ENV] = receiver.url;
    process.env[DELIVERY_SECRET_ENV] = DELIVERY_SECRET;
  });

  afterAll(async () => {
    for (const [name, value] of SAVED_ENV) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await receiver.close();
  });

  describe('sign-in', () => {
    test('an address with a static code signs in with it, and nothing is delivered', async () => {
      const email = address();
      const code = randomCode();
      expect((await createStatic({ email, code })).status).toBe(201);

      expect((await send(email)).status).toBe(204);
      const res = await verify(email, code);

      expect(res.status).toBe(201);
      expect(res.body.created).toBe(true);
      expect(deliveriesTo(email)).toBe(0);
    });

    test('works with no delivery URL configured', async () => {
      const email = address();
      const code = randomCode();
      await createStatic({ email, code });
      delete process.env[DELIVERY_URL_ENV];

      expect((await send(email)).status).toBe(204);
      expect((await verify(email, code)).status).toBe(201);
    });

    test('records each use, and the issued code is spent like a mailed one', async () => {
      const email = address();
      const code = randomCode();
      const created = await createStatic({ email, code });
      await send(email);
      expect((await verify(email, code)).status).toBe(201);

      const spent = await verify(email, code);
      const read = await api().get(
        `/api/v1/actor-auth/static-codes/${created.body.id}`
      );

      expect(spent.status).toBe(401);
      expect(spent.body.error.code).toBe('INVALID_TOKEN');
      expect(read.body.use_count).toBe(1);
      expect(read.body.last_used_at).toEqual(expect.any(String));
    });

    test('a wrong code is refused as a mailed one is', async () => {
      const email = address();
      const code = randomCode();
      await createStatic({ email, code });
      await send(email);

      const res = await verify(email, code === '123456' ? '654321' : '123456');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_TOKEN');
    });

    test('the first actor it creates is tagged test: true; an existing actor stays untagged', async () => {
      const fresh = address();
      const freshCode = randomCode();
      await createStatic({ email: fresh, code: freshCode });
      await send(fresh);
      const signedIn = await verify(fresh, freshCode);

      const existing = address();
      const actor = await api()
        .post('/api/v1/actors')
        .send({
          project_id: setup.projectId,
          name: 'existing',
          external_id: `email:${existing.toLowerCase()}`,
        });
      expect(actor.status).toBe(201);
      const existingCode = randomCode();
      await createStatic({ email: existing, code: existingCode });
      await send(existing);
      const again = await verify(existing, existingCode);

      const freshActor = await api().get(
        `/api/v1/actors/${signedIn.body.actor_id}`
      );
      const existingActor = await api().get(`/api/v1/actors/${actor.body.id}`);
      expect(again.body.actor_id).toBe(actor.body.id);
      expect(freshActor.body.tags).toEqual({ test: 'true' });
      expect(existingActor.body.tags ?? {}).toEqual({});
    });

    test('after expires_at the address gets delivered codes again', async () => {
      const email = address();
      const created = await createStatic({ email, code: randomCode() });
      await db.ActorAuthStaticCode.update(
        { expiresAt: new Date(Date.now() - 1000) },
        { where: { publicId: created.body.id } }
      );

      await send(email);

      expect(deliveriesTo(email)).toBe(1);
    });

    test('after delete the address gets delivered codes again', async () => {
      const email = address();
      const created = await createStatic({ email, code: randomCode() });
      const removed = await api().delete(
        `/api/v1/actor-auth/static-codes/${created.body.id}`
      );

      await send(email);

      expect(removed.status).toBe(204);
      expect(deliveriesTo(email)).toBe(1);
    });
  });

  describe('POST /api/v1/actor-auth/static-codes', () => {
    test('creates one per address, the code never returned', async () => {
      const email = address();
      const code = randomCode();
      const res = await createStatic({
        email: `  ${email} `,
        code,
        expires_at: '2099-01-01T00:00:00.000Z',
      });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        id: expect.stringMatching(/^astc_/),
        srn: `srn:project/${setup.projectId}/actor_auth_static_code/${res.body.id}`,
        project_id: setup.projectId,
        email: email.toLowerCase(),
        expires_at: '2099-01-01T00:00:00.000Z',
        last_used_at: null,
        use_count: 0,
      });
      expect(carries(res.body, code)).toBe(false);
    });

    test('a second static code for the address is 409 STATIC_CODE_EXISTS', async () => {
      const email = address();
      await createStatic({ email, code: randomCode() });

      const res = await createStatic({ email, code: randomCode() });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('STATIC_CODE_EXISTS');
    });

    test('400 for a code that is not six digits', async () => {
      const res = await createStatic({ email: address(), code: '12ab' });

      expect(res.status).toBe(400);
      expect(res.body.error.meta.field).toBe('code');
    });

    test('400 for an expires_at already past', async () => {
      const res = await createStatic({
        email: address(),
        code: randomCode(),
        expires_at: '2000-01-01T00:00:00.000Z',
      });

      expect(res.status).toBe(400);
      expect(res.body.error.meta.field).toBe('expires_at');
    });

    test('400 for an address that is not one', async () => {
      const res = await createStatic({ email: 'nope', code: randomCode() });

      expect(res.status).toBe(400);
      expect(res.body.error.meta.field).toBe('email');
    });

    test('401 unauthenticated', async () => {
      const res = await testClient
        .post('/api/v1/actor-auth/static-codes')
        .send({
          project_id: setup.projectId,
          email: address(),
          code: randomCode(),
        });

      expect(res.status).toBe(401);
    });

    test('403 without actor-auth:CreateStaticCode', async () => {
      const token = await createScopedPrincipal({
        adminToken: setup.adminToken,
        projectId: setup.projectId,
        username: `actorstatic-nocreate-${crypto.randomUUID()}`,
        actions: ['actor-auth:ListStaticCodes'],
      });

      const res = await createStatic(
        { email: address(), code: randomCode() },
        token
      );

      expect(res.status).toBe(403);
    });
  });

  describe('reads, update and delete', () => {
    test('list and get never return the code', async () => {
      const code = randomCode();
      const created = await createStatic({ email: address(), code });

      const list = await api()
        .get('/api/v1/actor-auth/static-codes')
        .query({ project_id: setup.projectId });
      const read = await api().get(
        `/api/v1/actor-auth/static-codes/${created.body.id}`
      );

      expect(list.status).toBe(200);
      expect(
        list.body.data.map((row: { id: string }) => {
          return row.id;
        })
      ).toContain(created.body.id);
      expect(read.status).toBe(200);
      expect(read.body.id).toBe(created.body.id);
      expect(carries([list.body, read.body], code)).toBe(false);
    });

    test('PATCH changes the code and clears the expiry', async () => {
      const email = address();
      const created = await createStatic({
        email,
        code: randomCode(),
        expires_at: '2099-01-01T00:00:00.000Z',
      });
      const code = randomCode();

      const res = await api()
        .patch(`/api/v1/actor-auth/static-codes/${created.body.id}`)
        .send({ code, expires_at: null });
      await send(email);

      expect(res.status).toBe(200);
      expect(res.body.expires_at).toBeNull();
      expect(carries(res.body, code)).toBe(false);
      expect((await verify(email, code)).status).toBe(201);
    });

    test('PATCH moving onto an address with a static code is 409', async () => {
      const taken = address();
      await createStatic({ email: taken, code: randomCode() });
      const created = await createStatic({
        email: address(),
        code: randomCode(),
      });

      const res = await api()
        .patch(`/api/v1/actor-auth/static-codes/${created.body.id}`)
        .send({ email: taken });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('STATIC_CODE_EXISTS');
    });

    test('PATCH with no field is 400', async () => {
      const created = await createStatic({
        email: address(),
        code: randomCode(),
      });

      const res = await api()
        .patch(`/api/v1/actor-auth/static-codes/${created.body.id}`)
        .send({});

      expect(res.status).toBe(400);
    });

    test("another project's static code is 404", async () => {
      const created = await createStatic({
        email: address(),
        code: randomCode(),
      });
      const outsider = await createScopedPrincipal({
        adminToken: setup.adminToken,
        projectId: setup.otherProjectId as string,
        username: `actorstatic-outsider-${crypto.randomUUID()}`,
        actions: ['actor-auth:*'],
      });

      const res = await api(outsider).get(
        `/api/v1/actor-auth/static-codes/${created.body.id}`
      );

      expect(res.status).toBe(404);
    });

    test('the code appears in no audit entry', async () => {
      const code = randomCode();
      const created = await createStatic({ email: address(), code });
      await api()
        .patch(`/api/v1/actor-auth/static-codes/${created.body.id}`)
        .send({ code });

      const audit = await api(setup.adminToken)
        .get('/api/v1/audit-log')
        .query({ project_id: setup.projectId, limit: 100 });

      expect(audit.status).toBe(200);
      expect(carries(audit.body, code)).toBe(false);
    });
  });
});
