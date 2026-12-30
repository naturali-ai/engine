import crypto from 'node:crypto';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/**
 * An operation no policy opens says which credential it takes. A refusal
 * blames policies only where policies decided it.
 */

const AUDIENCE = 'https://api.example.com';

type Answer = {
  status: number;
  body: {
    error: { code: string; hint?: string; message: string; meta?: unknown };
  };
};

const expectAdminOnly = (args: {
  res: Answer;
  action: string;
  message: string;
}) => {
  const { error } = args.res.body;
  expect(args.res.status).toBe(403);
  expect(error.code).toBe('ADMIN_CREDENTIAL_REQUIRED');
  expect(error.message).toBe(args.message);
  expect(error.hint).toContain('No policy opens it');
  expect(error.meta).toEqual({ action: args.action });
};

describe('An operation that takes an admin credential', () => {
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;
  const savedAudience = process.env.ACTOR_TOKEN_AUDIENCE;
  let adminToken: string;
  let adminKeyId: string;
  let projectId: string;
  let otherProjectId: string;
  let organizationKey: string;
  let organizationId: string;
  const callers: Record<string, string> = {};

  const createKey = async (args: {
    token: string;
    body: Record<string, unknown>;
  }): Promise<{ id: string; key: string }> => {
    const res = await authenticatedTestClient(args.token)
      .post('/api/v1/api-keys')
      .send({ name: crypto.randomUUID(), ...args.body });
    expect(res.status).toBe(201);
    return { id: res.body.id, key: res.body.key };
  };

  beforeAll(async () => {
    process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const setup = await setupProjectWithUsers({
      prefix: 'admincred',
      policyActions: ['*'],
      createOtherProject: true,
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    otherProjectId = setup.otherProjectId!;
    const admin = authenticatedTestClient(adminToken);

    const actor = await admin
      .post('/api/v1/actors')
      .send({ project_id: projectId, name: 'admincred' });
    expect(actor.status).toBe(201);
    const actorToken = await admin.post('/api/v1/actor-tokens').send({
      actor_id: actor.body.id,
      audience: AUDIENCE,
      policy_ids: [setup.policyId],
    });
    expect(actorToken.body).toHaveProperty('access_token');

    callers.user = setup.userToken;
    callers.userKey = (
      await createKey({ token: setup.userToken, body: {} })
    ).key;
    callers.adminProjectKey = (
      await createKey({ token: adminToken, body: { project_id: projectId } })
    ).key;
    callers.actor = actorToken.body.access_token;

    const adminKey = await createKey({ token: adminToken, body: {} });
    adminKeyId = adminKey.id;

    const organization = await admin
      .post('/api/v1/organizations')
      .send({ name: 'admincred', owner_id: setup.userId });
    expect(organization.status).toBe(201);
    organizationId = organization.body.id;
    organizationKey = (
      await createKey({
        token: setup.userToken,
        body: { organization_id: organizationId },
      })
    ).key;
  });

  afterAll(() => {
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    if (savedAudience === undefined) delete process.env.ACTOR_TOKEN_AUDIENCE;
    else process.env.ACTOR_TOKEN_AUDIENCE = savedAudience;
  });

  test.each(['user', 'userKey', 'adminProjectKey', 'actor'])(
    'an instance-wide operation says so to %s',
    async (caller) => {
      expectAdminOnly({
        res: await authenticatedTestClient(callers[caller])
          .post('/api/v1/projects')
          .send({ name: 'nope' }),
        action: 'projects:CreateProject',
        message:
          "projects:CreateProject takes an unrestricted admin's credential, which this one is not.",
      });
    }
  );

  test('writing a global policy names what makes it admin-only', async () => {
    expectAdminOnly({
      res: await authenticatedTestClient(callers.user)
        .post('/api/v1/policies')
        .send({ document: { statement: [] } }),
      action: 'policies:CreatePolicy',
      message:
        "policies:CreatePolicy on a global policy takes an unrestricted admin's credential, which this one is not.",
    });
  });

  test('listing policies with no project names it', async () => {
    expectAdminOnly({
      res: await authenticatedTestClient(callers.user).get('/api/v1/policies'),
      action: 'policies:ListPolicies',
      message:
        "policies:ListPolicies on no one project takes an unrestricted admin's credential, which this one is not.",
    });
  });

  test("another user's key", async () => {
    expectAdminOnly({
      res: await authenticatedTestClient(callers.user).get(
        `/api/v1/api-keys/${adminKeyId}`
      ),
      action: 'api-keys:GetApiKey',
      message:
        "api-keys:GetApiKey on another user's API key takes an unrestricted admin's credential, which this one is not.",
    });
  });

  test('vouching for who is behind a key', async () => {
    expectAdminOnly({
      res: await authenticatedTestClient(callers.user)
        .post('/api/v1/api-keys')
        .send({ name: 'vouched', service: 'billing' }),
      action: 'api-keys:CreateApiKey',
      message:
        "api-keys:CreateApiKey with service or trusted_issuer takes an unrestricted admin's credential, which this one is not.",
    });
  });

  test('stamping system tags on a record it may create', async () => {
    expectAdminOnly({
      res: await authenticatedTestClient(callers.user)
        .post('/api/v1/actors')
        .send({
          project_id: projectId,
          name: 'stamped',
          system_tags: { 'acme:tier': 'gold' },
        }),
      action: 'actors:UpdateActorSystemTags',
      message:
        "actors:UpdateActorSystemTags takes an unrestricted admin's credential, which this one is not.",
    });
  });

  test('deleting a project takes an admin, pinned or not', async () => {
    expectAdminOnly({
      res: await authenticatedTestClient(callers.user).delete(
        `/api/v1/projects/${projectId}`
      ),
      action: 'projects:DeleteProject',
      message:
        "projects:DeleteProject takes an admin's credential, which this one is not.",
    });
  });

  test("a refusal an admin key's policies decide still names them", async () => {
    const policy = await authenticatedTestClient(adminToken)
      .post('/api/v1/policies')
      .send({
        document: {
          statement: [{ effect: 'Allow', action: ['projects:GetProject'] }],
        },
      });
    expect(policy.status).toBe(201);
    const narrowed = await createKey({
      token: adminToken,
      body: { policy_ids: [policy.body.id] },
    });
    const res = await authenticatedTestClient(narrowed.key).delete(
      `/api/v1/projects/${projectId}`
    );
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(res.body.error.meta.denied_by).toEqual({
      type: 'api_key',
      id: narrowed.id,
    });
  });

  test('an organization key on a key outside its organization names its scope', async () => {
    const outside = await createKey({
      token: callers.user,
      body: { project_id: otherProjectId },
    });
    const res = await authenticatedTestClient(organizationKey).get(
      `/api/v1/api-keys/${outside.id}`
    );
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('API_KEY_ORGANIZATION_SCOPE');
    expect(res.body.error.message).toBe(
      `This API key is scoped to organization '${organizationId}' and manages only the keys of it and of its projects.`
    );
    expect(res.body.error.hint).toContain('organization');
    expect(res.body.error.meta).toEqual({
      scoped_organization: organizationId,
      action: 'api-keys:GetApiKey',
    });
  });
});
