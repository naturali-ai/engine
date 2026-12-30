import { db } from 'src/db';
import { declareOrganizationQuotaRefusals } from 'src/errors';
import { snapshotProjectStorage } from 'src/lib/usageStorage';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * A `storage_bytes` quota scoped to an organization: it caps every project of
 * the organization together, and only an unrestricted credential reaches it.
 */

const ONE_MB = 1_000_000;

describe('Quotas — an organization storage_bytes quota', () => {
  let adminToken: string;
  let userToken: string;
  let organizationKey: string;
  let projectId: string;
  let otherProjectId: string;
  let organizationId: string;
  let organizationInternalId: number;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  const createOrganizationQuota = (args: {
    token?: string;
    body?: Record<string, unknown>;
  }) => {
    return authenticatedTestClient(args.token ?? adminToken)
      .post('/api/v1/quotas')
      .send({
        scope: 'organization',
        scope_ref: organizationId,
        metric: 'storage_bytes',
        window: 'current',
        limit: 5 * ONE_MB,
        ...args.body,
      });
  };

  const seedFootprint = async (args: { publicId: string; bytes: number }) => {
    const created = await admin()
      .post('/api/v1/files')
      .send({
        project_id: args.publicId,
        filename: `footprint-${args.publicId}.bin`,
        size: args.bytes,
      });
    expect(created.status).toBe(201);
    const project = await db.Project.findOne({
      where: { publicId: args.publicId },
    });
    await snapshotProjectStorage({
      projectId: project!.id as number,
      projectPublicId: args.publicId,
      now: new Date('2026-01-02T00:00:00.000Z'),
    });
  };

  const uploadFile = (args: { token?: string; projectPublicId: string }) => {
    return authenticatedTestClient(args.token ?? userToken)
      .post('/api/v1/files')
      .send({
        project_id: args.projectPublicId,
        filename: 'one-more.bin',
        size: 1000,
      });
  };

  const deleteOrganizationQuotas = async (): Promise<void> => {
    await db.Quota.destroy({
      where: { organizationId: organizationInternalId },
    });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'orgstoragequota',
      policyActions: [
        'quotas:*',
        'files:*',
        'evaluations:CreateDataset',
        'evaluations:CreateDatasetItem',
      ],
      createOtherProject: true,
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;
    otherProjectId = setup.otherProjectId!;

    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: 'Storage pool', owner_id: setup.userId });
    expect(organization.status).toBe(201);
    organizationId = organization.body.id;
    const row = await db.Organization.findOne({
      where: { publicId: organizationId },
    });
    organizationInternalId = row!.id as number;
    for (const project of [projectId, otherProjectId]) {
      const added = await admin().put(
        `/api/v1/organizations/${organizationId}/projects/${project}`
      );
      expect(added.status).toBe(204);
    }

    const key = await authenticatedTestClient(userToken)
      .post('/api/v1/api-keys')
      .send({ name: 'organization key', organization_id: organizationId });
    expect(key.status).toBe(201);
    organizationKey = key.body.key;

    await seedFootprint({ publicId: projectId, bytes: 3 * ONE_MB });
    await seedFootprint({ publicId: otherProjectId, bytes: 3 * ONE_MB });
  });

  afterEach(async () => {
    declareOrganizationQuotaRefusals({ refusals: {} });
    await deleteOrganizationQuotas();
  });

  describe('POST /api/v1/quotas', () => {
    test('401 without a credential', async () => {
      const res = await testClient.post('/api/v1/quotas').send({
        scope: 'organization',
        scope_ref: organizationId,
        metric: 'storage_bytes',
        window: 'current',
        limit: ONE_MB,
      });
      expect(res.status).toBe(401);
    });

    test('403 for a project credential allowed quotas:CreateQuota', async () => {
      const res = await createOrganizationQuota({ token: userToken });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADMIN_CREDENTIAL_REQUIRED');
    });

    test("403 for the organization's own key", async () => {
      const res = await createOrganizationQuota({ token: organizationKey });
      expect(res.status).toBe(403);
    });

    test('an unrestricted credential creates it, held by no project', async () => {
      const res = await createOrganizationQuota({});

      expect(res.status).toBe(201);
      expect(res.body.id).toBeDefined();
      expect(res.body).toMatchObject({
        project_id: null,
        scope: 'organization',
        scope_ref: organizationId,
        metric: 'storage_bytes',
        window: 'current',
        limit: 5 * ONE_MB,
        mode: 'enforce',
        current_usage: null,
      });
      expect(res.body.srn).toBe(
        `srn:organization/${organizationId}/quota/${res.body.id}`
      );
    });

    test('400 for monitor mode, which would record nothing', async () => {
      const res = await createOrganizationQuota({ body: { mode: 'monitor' } });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('400 with a project_id', async () => {
      const res = await createOrganizationQuota({
        body: { project_id: projectId },
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('400 for a scope_ref that names no organization', async () => {
      const res = await createOrganizationQuota({
        body: { scope_ref: 'org_missing0000000' },
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('400 for a flow metric', async () => {
      const res = await createOrganizationQuota({
        body: { metric: 'tokens', window: 'calendar_month' },
      });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/organization/);
    });

    test('409 for a second cap on the same organization', async () => {
      expect((await createOrganizationQuota({})).status).toBe(201);
      const res = await createOrganizationQuota({});
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('QUOTA_CONFLICT');
    });

    test('of concurrent creates, one is 201, the rest 409, and one row exists', async () => {
      const responses = await Promise.all(
        Array.from({ length: 8 }, () => {
          return createOrganizationQuota({});
        })
      );

      const statuses = responses.map((res) => {
        return res.status;
      });
      expect(
        statuses.filter((status) => {
          return status === 201;
        })
      ).toHaveLength(1);
      expect(
        statuses.filter((status) => {
          return status === 409;
        })
      ).toHaveLength(7);
      for (const res of responses.filter((r) => {
        return r.status === 409;
      })) {
        expect(res.body.error.code).toBe('QUOTA_CONFLICT');
      }
      expect(
        await db.Quota.count({
          where: { organizationId: organizationInternalId },
        })
      ).toBe(1);
    });
  });

  describe('GET, PATCH and DELETE /api/v1/quotas/{quota_id}', () => {
    let quotaId: string;

    beforeEach(async () => {
      quotaId = (await createOrganizationQuota({})).body.id;
    });

    test('an unrestricted credential reads it', async () => {
      const res = await admin().get(`/api/v1/quotas/${quotaId}`);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(quotaId);
    });

    test('a project credential reads nothing', async () => {
      const res = await authenticatedTestClient(userToken).get(
        `/api/v1/quotas/${quotaId}`
      );
      expect(res.status).toBe(404);
    });

    test("a project credential's list leaves it out", async () => {
      const res = await authenticatedTestClient(userToken).get(
        `/api/v1/quotas?project_id=${projectId}`
      );
      expect(res.status).toBe(200);
      expect(
        res.body.data.map((quota: { id: string }) => {
          return quota.id;
        })
      ).not.toContain(quotaId);
    });

    test('a project credential cannot lift it', async () => {
      const res = await authenticatedTestClient(userToken)
        .patch(`/api/v1/quotas/${quotaId}`)
        .send({ limit: 100 * ONE_MB });
      expect(res.status).toBe(403);
    });

    test("the organization's key cannot lift it", async () => {
      const res = await authenticatedTestClient(organizationKey)
        .patch(`/api/v1/quotas/${quotaId}`)
        .send({ limit: 100 * ONE_MB });
      expect(res.status).toBe(403);
    });

    test('an unrestricted credential raises it', async () => {
      const res = await admin()
        .patch(`/api/v1/quotas/${quotaId}`)
        .send({ limit: 10 * ONE_MB });
      expect(res.status).toBe(200);
      expect(res.body.limit).toBe(10 * ONE_MB);
    });

    test('it cannot be switched to monitor', async () => {
      const res = await admin()
        .patch(`/api/v1/quotas/${quotaId}`)
        .send({ mode: 'monitor' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('a project credential cannot delete it', async () => {
      const res = await authenticatedTestClient(userToken).delete(
        `/api/v1/quotas/${quotaId}`
      );
      expect(res.status).toBe(403);
    });

    test('an unrestricted credential deletes it', async () => {
      const res = await admin().delete(`/api/v1/quotas/${quotaId}`);
      expect(res.status).toBe(204);
      expect((await admin().get(`/api/v1/quotas/${quotaId}`)).status).toBe(404);
    });
  });

  describe('enforcement', () => {
    test('a write is admitted while the organization is under its cap', async () => {
      await createOrganizationQuota({ body: { limit: 10 * ONE_MB } });
      const res = await uploadFile({ projectPublicId: projectId });
      expect(res.status).toBe(201);
    });

    test('a write in any project is refused over the summed footprint', async () => {
      await createOrganizationQuota({});

      for (const project of [projectId, otherProjectId]) {
        const res = await uploadFile({
          token: adminToken,
          projectPublicId: project,
        });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('QUOTA_STORAGE_EXCEEDED');
        expect(res.body.error.meta).toEqual({
          metric: 'storage_bytes',
          limit: 5 * ONE_MB,
          used: expect.any(Number),
        });
        expect(res.body.error.meta.used).toBeGreaterThan(6 * ONE_MB);
      }
    });

    test('a read answers the summed footprint its refusal compares', async () => {
      const quota = await createOrganizationQuota({});
      expect(quota.status).toBe(201);

      const read = await admin().get(`/api/v1/quotas/${quota.body.id}`);
      expect(read.status).toBe(200);
      expect(read.body.current_usage).toEqual({
        window_key: 'current',
        count: expect.any(Number),
        resets_at: null,
      });
      expect(read.body.current_usage.count).toBe(6 * ONE_MB);

      const refused = await uploadFile({
        token: adminToken,
        projectPublicId: projectId,
      });
      expect(refused.status).toBe(409);
      // `used` adds the refused write's own 1000 bytes.
      expect(refused.body.error.meta.used).toBe(
        read.body.current_usage.count + 1000
      );
    });

    test('a dataset item write is never refused by it', async () => {
      await createOrganizationQuota({ body: { limit: ONE_MB } });
      const dataset = await authenticatedTestClient(userToken)
        .post('/api/v1/datasets')
        .send({ project_id: projectId, name: 'org cap dataset' });
      expect(dataset.status).toBe(201);

      const res = await authenticatedTestClient(userToken)
        .post(`/api/v1/datasets/${dataset.body.id}/items`)
        .send({ input: [{ role: 'user', content: 'hello' }] });
      expect(res.status).toBe(201);
    });

    test('the refusal is the code, status and hint the deployment registers', async () => {
      declareOrganizationQuotaRefusals({
        refusals: {
          storage_bytes: {
            code: 'PLAN_LIMIT_REACHED',
            status: 403,
            hint: 'Move to a plan with more storage.',
            meta: { resource: 'storage' },
          },
        },
      });
      await createOrganizationQuota({});

      const res = await uploadFile({ projectPublicId: projectId });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PLAN_LIMIT_REACHED');
      expect(res.body.error.hint).toBe('Move to a plan with more storage.');
      expect(res.body.error.meta).toMatchObject({
        resource: 'storage',
        metric: 'storage_bytes',
        limit: 5 * ONE_MB,
      });
      expect(res.body.error.meta.quota_id).toBeUndefined();
    });

    test("a project's own cap answers first, with its own code", async () => {
      declareOrganizationQuotaRefusals({
        refusals: {
          storage_bytes: {
            code: 'PLAN_LIMIT_REACHED',
            status: 403,
            hint: 'Move to a plan with more storage.',
            meta: {},
          },
        },
      });
      await createOrganizationQuota({});
      const projectQuota = await authenticatedTestClient(userToken)
        .post('/api/v1/quotas')
        .send({
          project_id: projectId,
          scope: 'project',
          metric: 'storage_bytes',
          window: 'current',
          limit: ONE_MB,
        });
      expect(projectQuota.status).toBe(201);

      try {
        const res = await uploadFile({ projectPublicId: projectId });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('QUOTA_STORAGE_EXCEEDED');
        expect(res.body.error.meta.quota_id).toBe(projectQuota.body.id);
      } finally {
        await authenticatedTestClient(userToken).delete(
          `/api/v1/quotas/${projectQuota.body.id}`
        );
      }
    });
  });
});
