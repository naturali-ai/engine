import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/**
 * A key carrying `policy_ids` is a credential narrowed to a capability set.
 * The narrowing holds only if the key cannot write a key wider than itself:
 * `POST /api-keys` hands back a raw key, and `PATCH /api-keys/{id}` rewrites the
 * boundary of a key the caller may already hold.
 */
describe('API key policy boundary', () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;
  let readPolicyId: string;
  let otherPolicyId: string;
  let fullPolicyId: string;
  let denyPolicyId: string;

  const createPolicy = async (
    statement: Record<string, unknown>[]
  ): Promise<string> => {
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/policies')
      .send({ document: { statement } });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const mintKey = async (args: { token: string; policyIds?: string[] }) => {
    const res = await authenticatedTestClient(args.token)
      .post('/api/v1/api-keys')
      .send({
        name: 'Boundary Key',
        project_id: projectId,
        ...(args.policyIds ? { policy_ids: args.policyIds } : {}),
      });
    expect(res.status).toBe(201);
    return res.body as { id: string; key: string; policy_ids: string[] };
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'akbound',
      policyActions: ['*'],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;

    readPolicyId = await createPolicy([
      { effect: 'Allow', action: ['secrets:ListSecrets'] },
    ]);
    otherPolicyId = await createPolicy([
      { effect: 'Allow', action: ['files:GetFile'] },
    ]);
    fullPolicyId = await createPolicy([{ effect: 'Allow', action: ['*'] }]);
    denyPolicyId = await createPolicy([
      { effect: 'Deny', action: ['files:DeleteFile'] },
    ]);
  });

  describe('a narrowed key', () => {
    test('is allowed an action inside its capability set', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [readPolicyId],
      });

      const res = await authenticatedTestClient(narrowed.key).get(
        `/api/v1/secrets?project_id=${projectId}`
      );

      expect(res.status).toBe(200);
    });

    test('is refused an action outside its capability set with 403', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [readPolicyId],
      });

      const res = await authenticatedTestClient(narrowed.key)
        .post('/api/v1/secrets')
        .send({ project_id: projectId, name: 'nope', value: 'x' });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });
  });

  describe('POST /api/v1/api-keys', () => {
    test('omitting policy_ids mints a key carrying the caller boundary', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [readPolicyId],
      });

      const minted = await mintKey({ token: narrowed.key });

      expect(minted.id).toBeDefined();
      expect(minted.policy_ids).toEqual([readPolicyId]);
    });

    test('a subset of the caller policies is accepted', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [readPolicyId, otherPolicyId],
      });

      const minted = await mintKey({
        token: narrowed.key,
        policyIds: [otherPolicyId],
      });

      expect(minted.policy_ids).toEqual([otherPolicyId]);
    });

    test('a policy outside the caller boundary returns 403', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [readPolicyId],
      });

      const res = await authenticatedTestClient(narrowed.key)
        .post('/api/v1/api-keys')
        .send({ name: 'Wider', policy_ids: [otherPolicyId] });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('API_KEY_POLICY_BOUNDARY');
      expect(res.body.error.meta).toEqual({
        key_policy_ids: [readPolicyId],
        requested_policy_ids: [otherPolicyId],
        ungranted: [
          {
            policy_id: otherPolicyId,
            statement: 0,
            action: 'files:GetFile',
            resource: `srn:project/${projectId}`,
          },
        ],
      });
    });

    test('policies the caller does not carry are accepted when its own cover them', async () => {
      const full = await mintKey({
        token: userToken,
        policyIds: [fullPolicyId],
      });

      const minted = await mintKey({
        token: full.key,
        policyIds: [readPolicyId, otherPolicyId],
      });

      expect(minted.policy_ids).toEqual([readPolicyId, otherPolicyId]);
    });

    test('a policy granting a caller of one action everything returns 403', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [readPolicyId],
      });

      const res = await authenticatedTestClient(narrowed.key)
        .post('/api/v1/api-keys')
        .send({ name: 'Everything', policy_ids: [readPolicyId, fullPolicyId] });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('API_KEY_POLICY_BOUNDARY');
      expect(res.body.error.meta.ungranted).toEqual([
        {
          policy_id: fullPolicyId,
          statement: 0,
          action: '*',
          resource: `srn:project/${projectId}`,
        },
      ]);
    });

    test('leaving out a Deny of the caller that its grants meet returns 403', async () => {
      const capped = await mintKey({
        token: userToken,
        policyIds: [fullPolicyId, denyPolicyId],
      });

      const res = await authenticatedTestClient(capped.key)
        .post('/api/v1/api-keys')
        .send({ name: 'Uncapped', policy_ids: [fullPolicyId] });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('API_KEY_POLICY_BOUNDARY');
    });

    test('a Deny of the caller is carried, or meets no grant', async () => {
      const capped = await mintKey({
        token: userToken,
        policyIds: [fullPolicyId, denyPolicyId],
      });

      const carried = await mintKey({
        token: capped.key,
        policyIds: [denyPolicyId, fullPolicyId],
      });
      const unmet = await mintKey({
        token: capped.key,
        policyIds: [readPolicyId],
      });

      expect(carried.policy_ids).toEqual([denyPolicyId, fullPolicyId]);
      expect(unmet.policy_ids).toEqual([readPolicyId]);
    });

    test('an unscoped key gives what its policies cover in every project', async () => {
      const unscoped = await authenticatedTestClient(userToken)
        .post('/api/v1/api-keys')
        .send({ name: 'Unscoped', policy_ids: [fullPolicyId] });
      expect(unscoped.status).toBe(201);

      const minted = await authenticatedTestClient(unscoped.body.key)
        .post('/api/v1/api-keys')
        .send({ name: 'Unscoped child', policy_ids: [readPolicyId] });

      expect(minted.status).toBe(201);
      expect(minted.body.project_id).toBeNull();
      expect(minted.body.policy_ids).toEqual([readPolicyId]);
    });

    test('an empty policy_ids returns 403', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [readPolicyId],
      });

      const res = await authenticatedTestClient(narrowed.key)
        .post('/api/v1/api-keys')
        .send({ name: 'Unbounded', policy_ids: [] });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('API_KEY_POLICY_BOUNDARY');
    });

    test('a key with no boundary is unaffected', async () => {
      const plain = await mintKey({ token: userToken });

      const minted = await mintKey({
        token: plain.key,
        policyIds: [otherPolicyId],
      });

      expect(minted.policy_ids).toEqual([otherPolicyId]);
    });

    test('unauthenticated request returns 401', async () => {
      const res = await authenticatedTestClient('sk_invalid')
        .post('/api/v1/api-keys')
        .send({ name: 'x' });

      expect(res.status).toBe(401);
    });
  });

  describe('PATCH /api/v1/api-keys/:api_key_id', () => {
    test('clearing its own policy_ids returns 403', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [readPolicyId],
      });

      const res = await authenticatedTestClient(narrowed.key)
        .patch(`/api/v1/api-keys/${narrowed.id}`)
        .send({ policy_ids: [] });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('API_KEY_POLICY_BOUNDARY');
    });

    test('widening another key returns 403', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [readPolicyId],
      });
      const target = await mintKey({
        token: userToken,
        policyIds: [readPolicyId],
      });

      const res = await authenticatedTestClient(narrowed.key)
        .patch(`/api/v1/api-keys/${target.id}`)
        .send({ policy_ids: [otherPolicyId] });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('API_KEY_POLICY_BOUNDARY');
    });

    test('another key takes a policy the caller only covers', async () => {
      const full = await mintKey({
        token: userToken,
        policyIds: [fullPolicyId],
      });
      const target = await mintKey({
        token: userToken,
        policyIds: [readPolicyId],
      });

      const res = await authenticatedTestClient(full.key)
        .patch(`/api/v1/api-keys/${target.id}`)
        .send({ policy_ids: [readPolicyId, otherPolicyId] });

      expect(res.status).toBe(200);
      expect(res.body.policy_ids).toEqual([readPolicyId, otherPolicyId]);
    });

    test('renaming leaves the boundary unchecked', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [readPolicyId],
      });

      const res = await authenticatedTestClient(narrowed.key)
        .patch(`/api/v1/api-keys/${narrowed.id}`)
        .send({ name: 'Renamed' });

      expect(res.status).toBe(200);
      expect(res.body.policy_ids).toEqual([readPolicyId]);
    });

    test('narrowing within the boundary is accepted', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [readPolicyId, otherPolicyId],
      });

      const res = await authenticatedTestClient(narrowed.key)
        .patch(`/api/v1/api-keys/${narrowed.id}`)
        .send({ policy_ids: [readPolicyId] });

      expect(res.status).toBe(200);
      expect(res.body.policy_ids).toEqual([readPolicyId]);
    });
  });

  describe('an api_key formation resource', () => {
    let deployPolicyId: string;

    const deployKeyStack = async (args: {
      token: string;
      name: string;
      policyIds?: string[];
    }) => {
      return authenticatedTestClient(args.token)
        .post('/api/v1/formations')
        .send({
          project_id: projectId,
          name: args.name,
          template: {
            resources: {
              Key: {
                type: 'api_key',
                properties: {
                  name: args.name,
                  ...(args.policyIds ? { policy_ids: args.policyIds } : {}),
                },
              },
            },
          },
        });
    };

    const keyNamed = async (name: string) => {
      const keys = await authenticatedTestClient(userToken).get(
        '/api/v1/api-keys?limit=100'
      );
      return (keys.body.data as { name: string; policy_ids: string[] }[]).find(
        (key) => {
          return key.name === name;
        }
      );
    };

    beforeAll(async () => {
      deployPolicyId = await createPolicy([
        { effect: 'Allow', action: ['formations:*', 'api-keys:*'] },
      ]);
    });

    test('omitting policy_ids mints a key carrying the deployer boundary', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [deployPolicyId],
      });

      const res = await deployKeyStack({
        token: narrowed.key,
        name: 'fbound-inherit',
      });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('active');
      expect((await keyNamed('fbound-inherit'))?.policy_ids).toEqual([
        deployPolicyId,
      ]);
    });

    test('a policy outside the deployer boundary is refused', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [deployPolicyId],
      });

      const res = await deployKeyStack({
        token: narrowed.key,
        name: 'fbound-wider',
        policyIds: [otherPolicyId],
      });

      expect(res.body.status).not.toBe('active');
      expect(JSON.stringify(res.body)).toContain('API_KEY_POLICY_BOUNDARY');
      expect(await keyNamed('fbound-wider')).toBeUndefined();
    });

    test('a policy the deployer covers under another id is deployed', async () => {
      const full = await mintKey({
        token: userToken,
        policyIds: [fullPolicyId],
      });

      const res = await deployKeyStack({
        token: full.key,
        name: 'fbound-covered',
        policyIds: [otherPolicyId],
      });

      expect(res.body.status).toBe('active');
      expect((await keyNamed('fbound-covered'))?.policy_ids).toEqual([
        otherPolicyId,
      ]);
    });

    test('an update clearing policy_ids is refused', async () => {
      const narrowed = await mintKey({
        token: userToken,
        policyIds: [deployPolicyId],
      });
      const created = await deployKeyStack({
        token: narrowed.key,
        name: 'fbound-clear',
        policyIds: [deployPolicyId],
      });
      expect(created.body.status).toBe('active');

      const res = await authenticatedTestClient(narrowed.key)
        .put(`/api/v1/formations/${created.body.id}`)
        .send({
          template: {
            resources: {
              Key: {
                type: 'api_key',
                properties: { name: 'fbound-clear', policy_ids: [] },
              },
            },
          },
        });

      expect(res.body.status).not.toBe('active');
      expect(JSON.stringify(res.body)).toContain('API_KEY_POLICY_BOUNDARY');
      expect((await keyNamed('fbound-clear'))?.policy_ids).toEqual([
        deployPolicyId,
      ]);
    });

    test('a deployer with no boundary is unaffected', async () => {
      const res = await deployKeyStack({
        token: userToken,
        name: 'fbound-plain',
        policyIds: [otherPolicyId],
      });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('active');
    });
  });
});
