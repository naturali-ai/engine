import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * An API key's SRN parents, `organization_id` and `user_id`, are pins: a list
 * filters by them, and a by-id call naming another parent answers the `404`
 * of a key that does not exist.
 */
describe('API key parent pins', () => {
  let adminToken: string;
  let ownerToken: string;
  let ownerId: string;
  let otherUserId: string;
  let organizationId: string;
  let otherOrganizationId: string;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };

  const createOrganization = async (name: string) => {
    const res = await asAdmin()
      .post('/api/v1/organizations')
      .send({ name, owner_id: ownerId });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const mintOrganizationKey = async () => {
    const res = await authenticatedTestClient(ownerToken)
      .post('/api/v1/api-keys')
      .send({ name: 'pinned', organization_id: organizationId });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const listedIds = async (query: Record<string, string>) => {
    const res = await asAdmin()
      .get('/api/v1/api-keys')
      .query({ ...query, limit: '100' });
    expect(res.status).toBe(200);
    return (res.body.data as { id: string }[]).map((key) => {
      return key.id;
    });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'apikeypins',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    ownerToken = setup.userToken;
    ownerId = setup.userId;
    const other = await asAdmin()
      .post('/api/v1/users')
      .send({ username: 'apikeypins-other', password: 'otherpass' });
    expect(other.status).toBe(201);
    otherUserId = other.body.id;
    organizationId = await createOrganization('Pinned keys');
    otherOrganizationId = await createOrganization('Other keys');
  });

  describe('/api/v1/api-keys/{api_key_id}', () => {
    const calls = {
      get: (id: string, query: Record<string, string>) => {
        return asAdmin().get(`/api/v1/api-keys/${id}`).query(query);
      },
      patch: (id: string, query: Record<string, string>) => {
        return asAdmin()
          .patch(`/api/v1/api-keys/${id}`)
          .query(query)
          .send({ name: 'renamed' });
      },
      delete: (id: string, query: Record<string, string>) => {
        return asAdmin().delete(`/api/v1/api-keys/${id}`).query(query);
      },
    };

    const otherParent = (param: 'organization_id' | 'user_id') => {
      return param === 'organization_id' ? otherOrganizationId : otherUserId;
    };

    test.each([
      ['get', 'organization_id'],
      ['get', 'user_id'],
      ['patch', 'organization_id'],
      ['patch', 'user_id'],
      ['delete', 'organization_id'],
      ['delete', 'user_id'],
    ] as const)('%s with another %s is not found', async (method, param) => {
      const id = await mintOrganizationKey();
      const res = await calls[method](id, { [param]: otherParent(param) });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
      const missing = await calls.get('key_V1StGXR8Z5jdHi6B', {});
      expect(res.body.error.message).toBe(
        missing.body.error.message.replace('key_V1StGXR8Z5jdHi6B', id)
      );
      const still = await calls.get(id, {});
      expect(still.status).toBe(200);
      expect(still.body.name).toBe('pinned');
    });

    test.each(['get', 'patch', 'delete'] as const)(
      '%s with the key own parents answers as without them',
      async (method) => {
        const id = await mintOrganizationKey();
        const res = await calls[method](id, {
          organization_id: organizationId,
          user_id: ownerId,
        });
        expect(res.status).toBe(method === 'delete' ? 204 : 200);
        if (method !== 'delete') expect(res.body.id).toBe(id);
      }
    );

    test('a pinned call without credentials is 401', async () => {
      const id = await mintOrganizationKey();
      const res = await testClient
        .get(`/api/v1/api-keys/${id}`)
        .query({ user_id: ownerId });
      expect(res.status).toBe(401);
    });
  });

  describe('GET /api/v1/api-keys', () => {
    test('filters by organization_id', async () => {
      const id = await mintOrganizationKey();
      expect(await listedIds({ organization_id: organizationId })).toContain(
        id
      );
      expect(
        await listedIds({ organization_id: otherOrganizationId })
      ).not.toContain(id);
    });

    test('filters by user_id', async () => {
      const id = await mintOrganizationKey();
      const owners = await listedIds({ user_id: ownerId });
      expect(owners).toContain(id);
      expect(await listedIds({ user_id: otherUserId })).not.toContain(id);
    });

    test('a pin naming nothing lists nothing', async () => {
      await mintOrganizationKey();
      expect(await listedIds({ user_id: 'user_V1StGXR8Z5jdHi6B' })).toEqual([]);
    });

    test('a repeated pin is 400', async () => {
      const res = await asAdmin().get(
        `/api/v1/api-keys?user_id=${ownerId}&user_id=${otherUserId}`
      );
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('POST /api/v1/api-keys', () => {
    test('a user_id pin of another user is refused', async () => {
      const res = await authenticatedTestClient(ownerToken)
        .post('/api/v1/api-keys')
        .query({ user_id: otherUserId })
        .send({ name: 'elsewhere' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      const listed = await asAdmin()
        .get('/api/v1/api-keys')
        .query({ user_id: ownerId, limit: '100' });
      expect(
        (listed.body.data as { name: string }[]).map((key) => {
          return key.name;
        })
      ).not.toContain('elsewhere');
    });

    test('a user_id pin of the caller creates the key', async () => {
      const res = await authenticatedTestClient(ownerToken)
        .post('/api/v1/api-keys')
        .query({ user_id: ownerId })
        .send({ name: 'mine' });
      expect(res.status).toBe(201);
      expect(res.body.user_id).toBe(ownerId);
    });
  });
});
