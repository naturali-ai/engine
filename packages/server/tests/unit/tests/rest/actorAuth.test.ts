import crypto from 'node:crypto';

import { db } from '../../../../src/db';
import { actorTokenAudience } from '../../../../src/lib/actorIssuer';
import {
  eventBus,
  type NaturaliEngineEvent,
} from '../../../../src/lib/eventBus';
import {
  createProjectPolicy,
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import {
  type CodeReceiver,
  DELIVERY_SECRET,
  startCodeReceiver,
  verifyDelivery,
} from '../../fixtures/codeReceiver';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * Sign-in by an emailed code: the send route issues a code and delivers it
 * with one signed POST to the operator's URL; verify spends it for an actor
 * token of the address's actor, found or created by its identity.
 */

const AUDIENCE = 'https://app.example.com';
const DELIVERY_URL_ENV = 'NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_URL';
const DELIVERY_SECRET_ENV =
  'NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_SECRET';
const DAILY_LIMIT_ENV =
  'NATURALI_ENGINE_ACTOR_SIGN_IN_CODES_PER_PROJECT_PER_DAY';
const SAVED_ENV = [
  DELIVERY_URL_ENV,
  DELIVERY_SECRET_ENV,
  DAILY_LIMIT_ENV,
  'TOOL_ASSERTION_PRIVATE_KEY',
].map((name) => {
  return [name, process.env[name]] as const;
});

/** True when `code` stands alone in some string value of `value`. */
const carriesCode = (value: unknown, code: string): boolean => {
  const token = new RegExp(`(^|[^A-Za-z0-9])${code}([^A-Za-z0-9]|$)`);
  if (typeof value === 'string') return token.test(value);
  if (Array.isArray(value)) {
    return value.some((item) => {
      return carriesCode(item, code);
    });
  }
  if (value && typeof value === 'object') {
    return Object.values(value).some((item) => {
      return carriesCode(item, code);
    });
  }
  return false;
};

describe('Actor auth', () => {
  let receiver: CodeReceiver;
  let setup: Awaited<ReturnType<typeof setupProjectWithUsers>>;
  let tokenPolicy: string;
  let privateKeyPem: string;

  const api = (token = setup.userToken) => {
    return authenticatedTestClient(token);
  };

  const address = () => {
    return `Person-${crypto.randomUUID()}@Example.com`;
  };

  const send = (email: string, token = setup.userToken, extra = {}) => {
    return api(token)
      .post('/api/v1/actor-auth/code')
      .send({ project_id: setup.projectId, email, ...extra });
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

  /** Sends a code to `email` and answers the code the receiver got. */
  const codeFor = async (email: string): Promise<string> => {
    const res = await send(email);
    expect(res.status).toBe(204);
    const delivery = receiver.lastFor(email.toLowerCase());
    if (!delivery) throw new Error(`no delivery for ${email}`);
    return delivery.body.code;
  };

  const actorsHolding = async (identity: string) => {
    const res = await api()
      .get('/api/v1/actors')
      .query({ project_id: setup.projectId, external_id: identity });
    return res.body.data as Array<{ id: string }>;
  };

  beforeAll(async () => {
    privateKeyPem = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    receiver = await startCodeReceiver();
    setup = await setupProjectWithUsers({
      prefix: 'actorauth',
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
    delete process.env[DAILY_LIMIT_ENV];
    receiver.state.status = 200;
  });

  afterAll(async () => {
    for (const [name, value] of SAVED_ENV) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await receiver.close();
  });

  describe('POST /api/v1/actor-auth/code', () => {
    test('delivers one signed POST carrying the address, the code and the project', async () => {
      const email = address();

      const res = await send(email);

      expect(res.status).toBe(204);
      const delivery = receiver.lastFor(email.toLowerCase());
      expect(delivery?.signed).toBe(true);
      expect(delivery?.body).toEqual({
        email: email.toLowerCase(),
        code: expect.stringMatching(/^\d{6}$/),
        purpose: 'sign_in',
        project_id: setup.projectId,
        expires_at: expect.any(String),
      });
    });

    test('stores only the hash of the code', async () => {
      const email = address();
      const code = await codeFor(email);

      const rows = await db.ActorSignInCode.findAll({
        where: { email: email.toLowerCase() },
        raw: true,
      });

      expect(rows).toHaveLength(1);
      expect(carriesCode(rows, code)).toBe(false);
    });

    test('a tampered delivery fails the signature check', async () => {
      const email = address();
      await codeFor(email);
      const delivery = receiver.lastFor(email.toLowerCase());
      if (!delivery) throw new Error('no delivery');

      const tampered = delivery.raw.replace(
        /"code":"\d{6}"/,
        '"code":"000000"'
      );

      expect(
        verifyDelivery({ raw: delivery.raw, signature: delivery.signature })
      ).toBe(true);
      expect(
        verifyDelivery({ raw: tampered, signature: delivery.signature })
      ).toBe(false);
    });

    test('answers 204 when the delivery fails, and records the failure without the code', async () => {
      const email = address();
      receiver.state.status = 500;

      const res = await send(email);

      expect(res.status).toBe(204);
      const delivery = receiver.lastFor(email.toLowerCase());
      const request = await db.ActorSignInRequest.findOne({
        where: { email: email.toLowerCase() },
        raw: true,
      });
      expect(request?.deliveryError).toMatchObject({
        code: 'ACTOR_SIGN_IN_CODE_DELIVERY_FAILED',
      });
      expect(carriesCode(request, delivery?.body.code ?? '')).toBe(false);
    });

    test('503 naming the setting when no delivery URL is configured', async () => {
      delete process.env[DELIVERY_URL_ENV];

      const res = await send(address());

      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe(
        'ACTOR_SIGN_IN_CODE_DELIVERY_NOT_CONFIGURED'
      );
      expect(res.body.error.message).toContain(DELIVERY_URL_ENV);
    });

    test('a second code within a minute is refused for the address', async () => {
      const email = address();
      await codeFor(email);

      const again = await send(email);

      expect(again.status).toBe(429);
      expect(again.body.error.code).toBe('ACTOR_SIGN_IN_CODE_ADDRESS_LIMIT');
    });

    test("the project's daily limit refuses past the operator's value", async () => {
      process.env[DAILY_LIMIT_ENV] = '2';
      const other = (email: string) => {
        return send(email, setup.adminToken, {
          project_id: setup.otherProjectId,
        });
      };

      const first = await other(address());
      const second = await other(address());
      const third = await other(address());

      expect(first.status).toBe(204);
      expect(second.status).toBe(204);
      expect(third.status).toBe(429);
      expect(third.body.error.code).toBe('ACTOR_SIGN_IN_CODE_PROJECT_LIMIT');
    });

    test('400 naming email for an address that is not one', async () => {
      const res = await send('not-an-address');

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.meta.field).toBe('email');
    });

    test('401 unauthenticated', async () => {
      const res = await testClient
        .post('/api/v1/actor-auth/code')
        .send({ project_id: setup.projectId, email: address() });

      expect(res.status).toBe(401);
    });

    test('403 without actor-auth:SendActorSignInCode', async () => {
      const token = await createScopedPrincipal({
        adminToken: setup.adminToken,
        projectId: setup.projectId,
        username: `actorauth-nosend-${crypto.randomUUID()}`,
        actions: ['actor-auth:VerifyActorSignInCode'],
      });

      const res = await send(address(), token);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });
  });

  describe('POST /api/v1/actor-auth/code/verify', () => {
    test('signs in email:<address>, creating the actor once and finding it after', async () => {
      const email = address();
      const first = await verify({ email, code: await codeFor(email) });
      await db.ActorSignInRequest.destroy({
        where: { email: email.toLowerCase() },
      });
      const second = await verify({ email, code: await codeFor(email) });

      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({
        actor_id: expect.stringMatching(/^actor_/),
        created: true,
        audience: AUDIENCE,
        policy_ids: [tokenPolicy],
        access_token: expect.any(String),
        refresh_token: expect.stringMatching(/^asrt_/),
      });
      expect(second.body.actor_id).toBe(first.body.actor_id);
      expect(second.body.created).toBe(false);
      const held = await actorsHolding(`email:${email.toLowerCase()}`);
      expect(
        held.map((actor) => {
          return actor.id;
        })
      ).toEqual([first.body.actor_id]);
    });

    test('an address linked to another actor signs in as that actor', async () => {
      const email = address().toLowerCase();
      const actor = await api()
        .post('/api/v1/actors')
        .send({ project_id: setup.projectId, name: 'linked' });
      const linked = await api()
        .post(`/api/v1/actors/${actor.body.id}/identities`)
        .send({ identity: `email:${email}` });
      expect(linked.status).toBe(201);

      const res = await verify({ email, code: await codeFor(email) });

      expect(res.status).toBe(201);
      expect(res.body.actor_id).toBe(actor.body.id);
      expect(res.body.created).toBe(false);
    });

    test("a request carrying another person's actor token signs the person in", async () => {
      const actions = [
        'actor-auth:VerifyActorSignInCode',
        'actors:CreateActor',
        'actors:CreateActorToken',
        'actors:RefreshActorToken',
      ];
      const admin = api(setup.adminToken);
      const granted = await admin.post('/api/v1/policies').send({
        project_id: setup.projectId,
        document: { statement: [{ effect: 'Allow', action: actions }] },
      });
      expect(granted.status).toBe(201);
      const other = await admin
        .post('/api/v1/actors')
        .send({ project_id: setup.projectId, name: 'signed in before' });
      const carried = await admin.post('/api/v1/actor-tokens').send({
        actor_id: other.body.id,
        audience: actorTokenAudience(),
        policy_ids: [granted.body.id],
      });
      expect(carried.status).toBe(201);
      const email = address();

      const res = await verify(
        {
          email,
          code: await codeFor(email),
          policy_ids: [granted.body.id],
        },
        carried.body.access_token
      );

      expect(res.status).toBe(201);
      expect(res.body.created).toBe(true);
      expect(res.body.actor_id).not.toBe(other.body.id);
    });

    test('a code is single-use', async () => {
      const email = address();
      const code = await codeFor(email);

      const first = await verify({ email, code });
      const again = await verify({ email, code });

      expect(first.status).toBe(201);
      expect(again.status).toBe(401);
      expect(again.body.error.code).toBe('INVALID_TOKEN');
    });

    test('an expired code is refused', async () => {
      const email = address();
      const code = await codeFor(email);
      await db.ActorSignInCode.update(
        { expiresAt: new Date(Date.now() - 1000) },
        { where: { email: email.toLowerCase() } }
      );

      const res = await verify({ email, code });

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('EXPIRED_TOKEN');
    });

    test('five wrong guesses destroy the code', async () => {
      const email = address();
      const code = await codeFor(email);
      const wrong = code === '000000' ? '111111' : '000000';

      const guesses = [];
      for (let i = 0; i < 5; i += 1) {
        guesses.push(await verify({ email, code: wrong }));
      }
      const right = await verify({ email, code });

      expect(
        guesses.slice(0, 4).map((res) => {
          return res.body.error.code;
        })
      ).toEqual([
        'INVALID_TOKEN',
        'INVALID_TOKEN',
        'INVALID_TOKEN',
        'INVALID_TOKEN',
      ]);
      expect(guesses[4].status).toBe(429);
      expect(guesses[4].body.error.code).toBe('TOO_MANY_ATTEMPTS');
      expect(right.status).toBe(401);
      expect(right.body.error.code).toBe('INVALID_TOKEN');
    });

    test("another project's code is refused", async () => {
      const email = address();
      const code = await codeFor(email);

      const res = await verify(
        { project_id: setup.otherProjectId, email, code },
        setup.adminToken
      );

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_TOKEN');
    });

    test('a policy the caller does not hold is refused as by POST /actor-tokens, and leaves the code', async () => {
      const email = address();
      const code = await codeFor(email);
      const granted = await createProjectPolicy({
        adminToken: setup.adminToken,
        projectId: setup.projectId,
        actions: ['files:GetFile'],
      });

      const refused = await verify({ email, code, policy_ids: [granted] });
      const allowed = await verify({ email, code });

      expect(refused.status).toBe(403);
      expect(refused.body.error.code).toBe('POLICY_GRANT_NOT_HELD');
      expect(allowed.status).toBe(201);
    });

    test('400 naming policy_ids without any, leaving the code', async () => {
      const email = address();
      const code = await codeFor(email);

      const refused = await verify({ email, code, policy_ids: undefined });
      const allowed = await verify({ email, code });

      expect(refused.status).toBe(400);
      expect(refused.body.error.meta.field).toBe('policy_ids');
      expect(allowed.status).toBe(201);
    });

    test('the code appears in no event and no audit entry', async () => {
      const email = address();
      const seen: NaturaliEngineEvent[] = [];
      const listener = (event: NaturaliEngineEvent) => {
        seen.push(event);
      };
      eventBus.on('naturali-engine:event', listener);
      let code: string;
      try {
        code = await codeFor(email);
        const res = await verify({ email, code });
        expect(res.status).toBe(201);
      } finally {
        eventBus.off('naturali-engine:event', listener);
      }

      const audit = await api(setup.adminToken)
        .get('/api/v1/audit-log')
        .query({ project_id: setup.projectId, limit: 100 });

      expect(audit.status).toBe(200);
      expect(carriesCode(seen, code)).toBe(false);
      expect(carriesCode(audit.body, code)).toBe(false);
    });

    test('401 unauthenticated', async () => {
      const res = await testClient
        .post('/api/v1/actor-auth/code/verify')
        .send({ email: address(), code: '123456', audience: AUDIENCE });

      expect(res.status).toBe(401);
    });

    test('403 without actor-auth:VerifyActorSignInCode, leaving the code', async () => {
      const email = address();
      const code = await codeFor(email);
      const token = await createScopedPrincipal({
        adminToken: setup.adminToken,
        projectId: setup.projectId,
        username: `actorauth-noverify-${crypto.randomUUID()}`,
        actions: ['actors:*'],
      });

      const res = await verify({ email, code }, token);
      const own = await verify({ email, code });

      expect(res.status).toBe(403);
      expect(own.status).toBe(201);
    });

    test('403 without actors:CreateActorToken, leaving the code', async () => {
      const email = address();
      const code = await codeFor(email);
      const token = await createScopedPrincipal({
        adminToken: setup.adminToken,
        projectId: setup.projectId,
        username: `actorauth-notoken-${crypto.randomUUID()}`,
        actions: [
          'actor-auth:VerifyActorSignInCode',
          'actors:CreateActor',
          'actors:GetActor',
        ],
      });

      const res = await verify({ email, code }, token);
      const own = await verify({ email, code });

      expect(res.status).toBe(403);
      expect(own.status).toBe(201);
    });
  });
});
