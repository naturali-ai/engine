import { db } from 'src/db';
import { declareOrganizationQuotaRefusals } from 'src/errors';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { freshProjectAndAgent } from '../../fixtures/quotaSeed';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * `triggers` quotas: the count of trigger records that exist, for a project
 * or every project of an organization, checked where a trigger is created.
 */

type Fresh = Awaited<ReturnType<typeof freshProjectAndAgent>>;

describe('Quotas — triggers', () => {
  let adminToken: string;
  let userToken: string;
  let ownerId: string;
  let policyId: string;
  let counter = 0;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'triggersquota',
      policyActions: ['quotas:*', 'triggers:*'],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    ownerId = setup.userId;
    policyId = setup.policyId!;
  });

  afterEach(() => {
    declareOrganizationQuotaRefusals({ refusals: {} });
  });

  const fresh = (name: string): Promise<Fresh> => {
    return freshProjectAndAgent({ adminToken, name });
  };

  const createTrigger = (project: Fresh) => {
    counter += 1;
    return admin()
      .post('/api/v1/triggers')
      .send({
        project_id: project.projectPublicId,
        policy_ids: [policyId],
        name: `hook-${counter}`,
        type: 'webhook',
        target_type: 'agent',
        target_id: project.agentPublicId,
      });
  };

  const seedTriggers = async (project: Fresh, count: number) => {
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const res = await createTrigger(project);
      expect(res.status).toBe(201);
      ids.push(res.body.id);
    }
    return ids;
  };

  const createProjectQuota = (project: Fresh, body = {}) => {
    return admin()
      .post('/api/v1/quotas')
      .send({
        project_id: project.projectPublicId,
        scope: 'project',
        metric: 'triggers',
        window: 'current',
        limit: 2,
        ...body,
      });
  };

  const createOrganization = async (projects: Fresh[]): Promise<string> => {
    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: `Triggers pool ${counter}`, owner_id: ownerId });
    expect(organization.status).toBe(201);
    for (const project of projects) {
      const added = await admin().put(
        `/api/v1/organizations/${organization.body.id}/projects/${project.projectPublicId}`
      );
      expect(added.status).toBe(204);
    }
    return organization.body.id;
  };

  const createOrganizationQuota = (args: {
    organizationId: string;
    token?: string;
    body?: Record<string, unknown>;
  }) => {
    return authenticatedTestClient(args.token ?? adminToken)
      .post('/api/v1/quotas')
      .send({
        scope: 'organization',
        scope_ref: args.organizationId,
        metric: 'triggers',
        window: 'current',
        limit: 3,
        ...args.body,
      });
  };

  describe('POST /api/v1/quotas', () => {
    test('401 without a credential', async () => {
      const res = await testClient.post('/api/v1/quotas').send({
        scope: 'project',
        metric: 'triggers',
        window: 'current',
        limit: 1,
      });
      expect(res.status).toBe(401);
    });

    test('creates a project quota that reports the count', async () => {
      const project = await fresh('trq-create');
      await seedTriggers(project, 1);

      const res = await createProjectQuota(project);
      expect(res.status).toBe(201);
      expect(res.body.id).toBeDefined();
      expect(res.body).toMatchObject({
        scope: 'project',
        metric: 'triggers',
        window: 'current',
        limit: 2,
        mode: 'enforce',
      });

      const read = await admin().get(`/api/v1/quotas/${res.body.id}`);
      expect(read.status).toBe(200);
      expect(read.body.current_usage).toEqual({
        window_key: 'current',
        count: 1,
        resets_at: null,
      });
    });

    test.each([
      ['a windowed window', { window: 'calendar_month' }],
      ['monitor mode', { mode: 'monitor' }],
      ['a fractional limit', { limit: 1.5 }],
      ['an agent scope', { scope: 'agent' }],
    ])('400 for %s', async (_name, body) => {
      const project = await fresh(`trq-400-${counter++}`);
      const res = await createProjectQuota(project, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('a quota cannot be switched to monitor', async () => {
      const project = await fresh('trq-patch');
      const created = await createProjectQuota(project);
      expect(created.status).toBe(201);
      const res = await admin()
        .patch(`/api/v1/quotas/${created.body.id}`)
        .send({ mode: 'monitor' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('a project quota on POST /api/v1/triggers', () => {
    test('refuses the create past the cap, and a delete frees a slot', async () => {
      const project = await fresh('trq-enforce');
      const ids = await seedTriggers(project, 2);
      const quota = await createProjectQuota(project, { limit: 2 });
      expect(quota.status).toBe(201);

      const refused = await createTrigger(project);
      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('QUOTA_EXCEEDED');
      expect(refused.body.error.meta).toMatchObject({
        quota_id: quota.body.id,
        metric: 'triggers',
        limit: 2,
        used: 2,
      });
      expect(refused.headers['retry-after']).toBeUndefined();

      const deleted = await admin().delete(`/api/v1/triggers/${ids[0]}`);
      expect(deleted.status).toBe(204);
      const admitted = await createTrigger(project);
      expect(admitted.status).toBe(201);
    });

    test('admits creates under the cap', async () => {
      const project = await fresh('trq-under');
      const quota = await createProjectQuota(project, { limit: 2 });
      expect(quota.status).toBe(201);
      await seedTriggers(project, 2);
    });

    test('concurrent creates never pass the last slot', async () => {
      const project = await fresh('trq-race');
      await seedTriggers(project, 1);
      const quota = await createProjectQuota(project, { limit: 2 });
      expect(quota.status).toBe(201);

      const results = await Promise.all(
        Array.from({ length: 5 }, () => {
          return createTrigger(project);
        })
      );
      const statuses = results
        .map((res) => {
          return res.status;
        })
        .sort();
      expect(statuses).toEqual([201, 429, 429, 429, 429]);
      expect(
        await db.Trigger.count({
          where: { projectId: project.projectInternalId },
        })
      ).toBe(2);
    });

    test('refuses a trigger a formation creates', async () => {
      const project = await fresh('trq-formation');
      const quota = await createProjectQuota(project, { limit: 1 });
      expect(quota.status).toBe(201);
      await seedTriggers(project, 1);

      const res = await admin()
        .post('/api/v1/formations')
        .send({
          project_id: project.projectPublicId,
          name: 'trq-formation',
          template: {
            resources: {
              Hook: {
                type: 'trigger',
                properties: {
                  policy_ids: [policyId],
                  name: 'formation-hook',
                  type: 'webhook',
                  target_type: 'agent',
                  target_id: project.agentPublicId,
                },
              },
            },
          },
        });
      const formation = await admin().get(`/api/v1/formations/${res.body.id}`);
      expect(formation.body.status).toBe('failed');
      expect(JSON.stringify(formation.body)).toContain('QUOTA_EXCEEDED');
      expect(
        await db.Trigger.count({
          where: { projectId: project.projectInternalId },
        })
      ).toBe(1);
    });
  });

  describe('an organization quota', () => {
    test('403 for a project credential allowed quotas:CreateQuota', async () => {
      const project = await fresh('trq-org-403');
      const organizationId = await createOrganization([project]);
      const res = await createOrganizationQuota({
        organizationId,
        token: userToken,
      });
      expect(res.status).toBe(403);
    });

    test('400 for monitor mode', async () => {
      const project = await fresh('trq-org-monitor');
      const organizationId = await createOrganization([project]);
      const res = await createOrganizationQuota({
        organizationId,
        body: { mode: 'monitor' },
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('sums every project and refuses unregistered with 429 QUOTA_EXCEEDED', async () => {
      const first = await fresh('trq-org-a');
      const second = await fresh('trq-org-b');
      const organizationId = await createOrganization([first, second]);
      await seedTriggers(first, 2);
      await seedTriggers(second, 1);
      const quota = await createOrganizationQuota({ organizationId });
      expect(quota.status).toBe(201);

      const read = await admin().get(`/api/v1/quotas/${quota.body.id}`);
      expect(read.body.current_usage.count).toBe(3);

      const refused = await createTrigger(second);
      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('QUOTA_EXCEEDED');
      expect(refused.body.error.meta).toEqual({
        metric: 'triggers',
        limit: 3,
        used: 3,
      });
    });

    test('refuses with the code, status and hint the deployment registers', async () => {
      const project = await fresh('trq-org-registered');
      const organizationId = await createOrganization([project]);
      await seedTriggers(project, 1);
      const quota = await createOrganizationQuota({
        organizationId,
        body: { limit: 1 },
      });
      expect(quota.status).toBe(201);
      declareOrganizationQuotaRefusals({
        refusals: {
          triggers: {
            code: 'PLAN_LIMIT_REACHED',
            status: 403,
            hint: 'Upgrade for more triggers.',
            meta: { resource: 'triggers' },
          },
        },
      });

      const refused = await createTrigger(project);
      expect(refused.status).toBe(403);
      expect(refused.body.error.code).toBe('PLAN_LIMIT_REACHED');
      expect(refused.body.error.hint).toBe('Upgrade for more triggers.');
      expect(refused.body.error.meta).toEqual({
        resource: 'triggers',
        metric: 'triggers',
        limit: 1,
        used: 1,
      });
    });

    test("a project's own breach answers before its organization's", async () => {
      const project = await fresh('trq-org-both');
      const organizationId = await createOrganization([project]);
      await seedTriggers(project, 1);
      const organizationQuota = await createOrganizationQuota({
        organizationId,
        body: { limit: 1 },
      });
      expect(organizationQuota.status).toBe(201);
      const projectQuota = await createProjectQuota(project, { limit: 1 });
      expect(projectQuota.status).toBe(201);

      const refused = await createTrigger(project);
      expect(refused.status).toBe(429);
      expect(refused.body.error.meta.quota_id).toBe(projectQuota.body.id);
    });

    test("a deleted project's triggers stop counting", async () => {
      const kept = await fresh('trq-org-kept');
      const gone = await fresh('trq-org-gone');
      const organizationId = await createOrganization([kept, gone]);
      await seedTriggers(kept, 1);
      await seedTriggers(gone, 1);
      const quota = await createOrganizationQuota({
        organizationId,
        body: { limit: 2 },
      });
      expect(quota.status).toBe(201);
      expect((await createTrigger(kept)).status).toBe(429);

      const deleted = await admin().delete(
        `/api/v1/projects/${gone.projectPublicId}?force=true`
      );
      expect(deleted.status).toBe(204);

      const admitted = await createTrigger(kept);
      expect(admitted.status).toBe(201);
    });
  });
});
