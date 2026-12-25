import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

describe('POST /api/v1/iam/policy-coverage', () => {
  let adminToken: string;
  let userToken: string;
  let noPermToken: string;
  let projectId: string;
  let fullPolicyId: string;
  let readPolicyId: string;
  let denyPolicyId: string;

  const createPolicy = async (
    statement: Record<string, unknown>[],
    owner: { project_id?: string; published?: boolean } = { published: true }
  ): Promise<string> => {
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/policies')
      .send({ ...owner, document: { statement } });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const coverage = (token: string, body: Record<string, unknown>) => {
    return authenticatedTestClient(token)
      .post('/api/v1/iam/policy-coverage')
      .send(body);
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'polcover',
      policyActions: ['*'],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    noPermToken = setup.noPermToken as string;
    projectId = setup.projectId;
    fullPolicyId = await createPolicy([{ effect: 'Allow', action: ['*'] }]);
    readPolicyId = await createPolicy([
      { effect: 'Allow', action: ['files:GetFile'] },
    ]);
    denyPolicyId = await createPolicy([
      { effect: 'Deny', action: ['files:DeleteFile'] },
    ]);
  });

  test('a policy the holder covers under another id is covered', async () => {
    const own = await createPolicy(
      [{ effect: 'Allow', action: ['embeddings:CreateEmbeddings'] }],
      { project_id: projectId }
    );

    const res = await coverage(userToken, {
      holder_policy_ids: [fullPolicyId],
      policy_ids: [readPolicyId, own],
      project_id: projectId,
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ covered: true, ungranted: [] });
  });

  test('a grant the holder lacks is named', async () => {
    const res = await coverage(userToken, {
      holder_policy_ids: [readPolicyId],
      policy_ids: [readPolicyId, fullPolicyId],
      project_id: projectId,
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      covered: false,
      ungranted: [
        {
          policy_id: fullPolicyId,
          statement: 0,
          action: '*',
          resource: `srn:project/${projectId}`,
        },
      ],
    });
  });

  test('a Deny of the holder is covered only when it is carried', async () => {
    const dropped = await coverage(userToken, {
      holder_policy_ids: [fullPolicyId, denyPolicyId],
      policy_ids: [fullPolicyId],
    });
    const carried = await coverage(userToken, {
      holder_policy_ids: [fullPolicyId, denyPolicyId],
      policy_ids: [fullPolicyId, denyPolicyId],
    });

    expect(dropped.body.covered).toBe(false);
    expect(carried.body.covered).toBe(true);
  });

  test('a project policy covers nothing in every project', async () => {
    const own = await createPolicy([{ effect: 'Allow', action: ['*'] }], {
      project_id: projectId,
    });
    const body = { holder_policy_ids: [own], policy_ids: [readPolicyId] };

    const everywhere = await coverage(userToken, body);
    const inProject = await coverage(userToken, {
      ...body,
      project_id: projectId,
    });

    expect(everywhere.body.covered).toBe(false);
    expect(inProject.body.covered).toBe(true);
  });

  test('a policy that does not exist or the caller may not read is 404', async () => {
    const hidden = await createPolicy(
      [{ effect: 'Allow', action: ['files:GetFile'] }],
      { published: false }
    );

    for (const policyId of ['pol_missing', hidden]) {
      const res = await coverage(userToken, {
        holder_policy_ids: [fullPolicyId],
        policy_ids: [policyId],
      });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
    }
  });

  test('a caller that reads no policy is 403', async () => {
    const res = await coverage(noPermToken, {
      holder_policy_ids: [fullPolicyId],
      policy_ids: [readPolicyId],
    });

    expect(res.status).toBe(403);
  });

  test('an empty list or a malformed field is 400', async () => {
    const bodies = [
      { holder_policy_ids: [], policy_ids: [readPolicyId] },
      { holder_policy_ids: [fullPolicyId], policy_ids: [] },
      { holder_policy_ids: [fullPolicyId], policy_ids: [1] },
      {
        holder_policy_ids: [fullPolicyId],
        policy_ids: [readPolicyId],
        project_id: 7,
      },
    ];
    for (const body of bodies) {
      const res = await coverage(userToken, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
  });

  test('an unauthenticated request is 401', async () => {
    const res = await testClient
      .post('/api/v1/iam/policy-coverage')
      .send({ holder_policy_ids: ['pol_a'], policy_ids: ['pol_b'] });

    expect(res.status).toBe(401);
  });
});
