import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/** `GET /quotas` narrowed by `scope` and `scope_ref`. */
describe('GET /api/v1/quotas filtered by scope and scope_ref', () => {
  let adminToken: string;
  let projectId: string;
  let keyId: string;
  let otherKeyId: string;
  let organizationId: string;
  let otherOrganizationId: string;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  const ids = (body: { data: { id: string }[] }) => {
    return body.data.map((quota) => {
      return quota.id;
    });
  };

  const created: Record<string, string> = {};

  const create = async (name: string, body: Record<string, unknown>) => {
    const res = await admin()
      .post('/api/v1/quotas')
      .send({
        metric: 'requests',
        window: 'calendar_month',
        limit: 100,
        ...body,
      });
    expect(res.status).toBe(201);
    created[name] = res.body.id;
  };

  const createOrganization = async (name: string, ownerId: string) => {
    const res = await admin()
      .post('/api/v1/organizations')
      .send({ name, owner_id: ownerId });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'quotafilters',
      policyActions: ['quotas:*'],
      createOtherProject: false,
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;

    for (const name of ['first', 'second']) {
      const key = await authenticatedTestClient(setup.userToken)
        .post('/api/v1/api-keys')
        .send({ name, project_id: projectId });
      expect(key.status).toBe(201);
      if (name === 'first') keyId = key.body.id;
      else otherKeyId = key.body.id;
    }
    organizationId = await createOrganization('Filters A', setup.userId);
    otherOrganizationId = await createOrganization('Filters B', setup.userId);

    await create('project', { project_id: projectId, scope: 'project' });
    await create('key', {
      project_id: projectId,
      scope: 'api_key',
      scope_ref: keyId,
    });
    await create('otherKey', {
      project_id: projectId,
      scope: 'api_key',
      scope_ref: otherKeyId,
    });
    for (const [name, ref] of [
      ['organization', organizationId],
      ['otherOrganization', otherOrganizationId],
    ]) {
      await create(name, {
        scope: 'organization',
        scope_ref: ref,
        metric: 'cost_usd',
        limit: 10,
      });
    }
  });

  test('scope and scope_ref answer only the quota of that organization', async () => {
    const res = await admin().get(
      `/api/v1/quotas?scope=organization&scope_ref=${organizationId}`
    );

    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([created.organization]);
    expect(res.body.data[0]).toMatchObject({
      scope: 'organization',
      scope_ref: organizationId,
    });
  });

  test('scope_ref names one api key of the project', async () => {
    const res = await admin().get(
      `/api/v1/quotas?project_id=${projectId}&scope=api_key&scope_ref=${keyId}`
    );

    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([created.key]);
  });

  test('scope alone answers every quota of that scope', async () => {
    const res = await admin().get(
      `/api/v1/quotas?project_id=${projectId}&scope=api_key`
    );

    expect(res.status).toBe(200);
    expect(ids(res.body).sort()).toEqual(
      [created.key, created.otherKey].sort()
    );
  });

  test('a cursor answers the next page under the same filters', async () => {
    const filter = `project_id=${projectId}&scope=api_key`;
    const first = await admin().get(`/api/v1/quotas?${filter}&limit=1`);
    expect(first.status).toBe(200);
    expect(first.body.next_cursor).toEqual(expect.any(String));

    const next = await admin().get(
      `/api/v1/quotas?${filter}&limit=1&cursor=${first.body.next_cursor}`
    );

    expect(next.status).toBe(200);
    expect([...ids(first.body), ...ids(next.body)].sort()).toEqual(
      [created.key, created.otherKey].sort()
    );
  });

  test('a cursor is refused under other filters', async () => {
    const first = await admin().get(
      `/api/v1/quotas?project_id=${projectId}&scope=api_key&limit=1`
    );
    expect(first.body.next_cursor).toEqual(expect.any(String));

    const res = await admin().get(
      `/api/v1/quotas?project_id=${projectId}&scope=api_key&scope_ref=${keyId}&limit=1&cursor=${first.body.next_cursor}`
    );

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_CURSOR');
  });

  test('an unknown scope is 400 VALIDATION_FAILED naming the parameter', async () => {
    const res = await admin().get(`/api/v1/quotas?scope=galaxy`);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.meta.parameter).toBe('scope');
  });

  test('a repeated scope_ref is 400 VALIDATION_FAILED, never every quota', async () => {
    const res = await admin().get(
      `/api/v1/quotas?scope=organization&scope_ref=${organizationId}&scope_ref=${otherOrganizationId}`
    );

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });
});
