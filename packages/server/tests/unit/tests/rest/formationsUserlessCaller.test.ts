import crypto from 'node:crypto';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/**
 * A formation write deploys as a user, so a credential that acts as no user
 * (an actor access token) is refused, naming the action of the route called and
 * the credential it takes: the token's policies allow the action, so none is
 * blamed.
 */

const AUDIENCE = 'https://api.example.com';

const storeTemplate = (name: string) => {
  return {
    resources: {
      Store: { type: 'memory_store', properties: { name } },
    },
  };
};

describe('Formation writes by a credential with no user', () => {
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;
  const savedAudience = process.env.ACTOR_TOKEN_AUDIENCE;
  let adminToken: string;
  let projectId: string;
  let actorToken: string;
  let formationId: string;
  let formationName: string;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  beforeAll(async () => {
    process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const setup = await setupProjectWithUsers({
      prefix: 'fuserless',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;

    const actor = await admin()
      .post('/api/v1/actors')
      .send({ project_id: projectId, name: `actor-${crypto.randomUUID()}` });
    expect(actor.status).toBe(201);
    const policy = await admin()
      .post('/api/v1/policies')
      .send({
        document: {
          statement: [
            { effect: 'Allow', action: ['formations:*', 'memories:*'] },
          ],
        },
      });
    expect(policy.status).toBe(201);
    const minted = await admin()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actor.body.id,
        audience: AUDIENCE,
        policy_ids: [policy.body.id],
      });
    expect(minted.status).toBe(201);
    actorToken = minted.body.access_token;

    formationName = `fuserless-${crypto.randomUUID()}`;
    const formation = await admin()
      .post('/api/v1/formations')
      .send({
        project_id: projectId,
        name: formationName,
        template: storeTemplate(`${formationName}-store`),
      });
    expect(formation.status).toBe(201);
    formationId = formation.body.id;
  });

  afterAll(() => {
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    if (savedAudience === undefined) delete process.env.ACTOR_TOKEN_AUDIENCE;
    else process.env.ACTOR_TOKEN_AUDIENCE = savedAudience;
  });

  const expectRefused = (
    res: { status: number; body: { error?: Record<string, unknown> } },
    action: string
  ) => {
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: 'USER_CREDENTIAL_REQUIRED',
      message: expect.stringContaining(action),
      hint: expect.stringContaining('No policy opens it'),
    });
    expect(res.body.error?.meta).toEqual({ action });
    expect(JSON.stringify(res.body.error)).not.toContain('policy_ids');
  };

  test('create names formations:CreateFormation', async () => {
    const res = await authenticatedTestClient(actorToken)
      .post('/api/v1/formations')
      .send({
        project_id: projectId,
        name: `fuserless-${crypto.randomUUID()}`,
        template: storeTemplate(`fuserless-${crypto.randomUUID()}`),
      });
    expectRefused(res, 'formations:CreateFormation');
  });

  test('update names formations:UpdateFormation', async () => {
    const res = await authenticatedTestClient(actorToken)
      .put(`/api/v1/formations/${formationId}`)
      .send({ template: storeTemplate(`${formationName}-store`) });
    expectRefused(res, 'formations:UpdateFormation');
  });

  test('delete names formations:DeleteFormation', async () => {
    const res = await authenticatedTestClient(actorToken).delete(
      `/api/v1/formations/${formationId}`
    );
    expectRefused(res, 'formations:DeleteFormation');
  });

  test('apply onto an existing formation names formations:ApplyFormation', async () => {
    const res = await authenticatedTestClient(actorToken)
      .post('/api/v1/formations/apply')
      .send({
        project_id: projectId,
        name: formationName,
        template: storeTemplate(`${formationName}-store`),
      });
    expectRefused(res, 'formations:ApplyFormation');
  });

  test('apply creating a formation names formations:ApplyFormation', async () => {
    const res = await authenticatedTestClient(actorToken)
      .post('/api/v1/formations/apply')
      .send({
        project_id: projectId,
        name: `fuserless-${crypto.randomUUID()}`,
        template: storeTemplate(`fuserless-${crypto.randomUUID()}`),
      });
    expectRefused(res, 'formations:ApplyFormation');
  });
});
