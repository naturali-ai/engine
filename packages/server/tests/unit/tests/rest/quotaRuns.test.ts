import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { db } from 'src/db';
import { declareOrganizationQuotaRefusals } from 'src/errors';
import { eventBus, type NaturaliEngineEvent } from 'src/lib/eventBus';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { freshProjectAndAgent, seedUsageEvent } from '../../fixtures/quotaSeed';
import { stampedLastMonth } from '../../fixtures/requestClock';
import {
  startStubChatProvider,
  type StubChatProvider,
} from '../../fixtures/stubChatProvider';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * `runs` quotas: one run per distinct generation plus one per tool execution,
 * over the window, for a project or every project of an organization. Usage
 * rows are seeded directly; there is no create API for a metered event.
 */

const ADMIT_MODEL = 'runs-quota-model';

type Fresh = Awaited<ReturnType<typeof freshProjectAndAgent>>;

const monthStart = (): string => {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
  ).toISOString();
};

describe('Quotas — runs', () => {
  let adminToken: string;
  let userToken: string;
  let ownerId: string;
  let stub: StubChatProvider;
  let toolServer: http.Server;
  let toolUrl: string;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'runsquota',
      policyActions: ['quotas:*'],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    ownerId = setup.userId;
    stub = await startStubChatProvider();

    const priceRes = await admin()
      .put('/api/v1/usage/prices')
      .send({
        prices: ['input_tokens', 'output_tokens'].map((component) => {
          return {
            provider: 'ollama',
            model: ADMIT_MODEL,
            component,
            unit: 'token',
            unit_price: 0,
            effective_from: '2020-01-01T00:00:00.000Z',
          };
        }),
      });
    expect(priceRes.status).toBe(200);

    toolServer = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => {
      toolServer.listen(0, '127.0.0.1', resolve);
    });
    toolUrl = `http://127.0.0.1:${(toolServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await stub.close();
    await new Promise<void>((resolve) => {
      toolServer.close(() => {
        resolve();
      });
    });
  });

  afterEach(() => {
    declareOrganizationQuotaRefusals({ refusals: {} });
  });

  const fresh = (name: string): Promise<Fresh> => {
    return freshProjectAndAgent({
      adminToken,
      name,
      baseUrl: stub.baseUrl,
      defaultModel: ADMIT_MODEL,
    });
  };

  /** `generations` events each carrying its own generation, plus tool executions. */
  const seedRuns = async (args: {
    projectInternalId: number;
    generations?: number;
    toolExecutions?: number;
  }): Promise<void> => {
    for (let i = 0; i < (args.generations ?? 0); i += 1) {
      const event = await seedUsageEvent({
        projectInternalId: args.projectInternalId,
      });
      await db.UsageEvent.update(
        { generationPublicId: `gen_seeded${event.publicId}` },
        { where: { id: (event as unknown as { id: number }).id } }
      );
    }
    for (let i = 0; i < (args.toolExecutions ?? 0); i += 1) {
      await seedUsageEvent({
        projectInternalId: args.projectInternalId,
        meterType: 'tool_execution',
      });
    }
  };

  const createOrganization = async (projects: string[]): Promise<string> => {
    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: `Runs pool ${projects[0]}`, owner_id: ownerId });
    expect(organization.status).toBe(201);
    for (const project of projects) {
      const added = await admin().put(
        `/api/v1/organizations/${organization.body.id}/projects/${project}`
      );
      expect(added.status).toBe(204);
    }
    return organization.body.id;
  };

  const createProjectQuota = (
    ctx: Fresh,
    body: Record<string, unknown> = {}
  ) => {
    return admin()
      .post('/api/v1/quotas')
      .send({
        project_id: ctx.projectPublicId,
        scope: 'project',
        metric: 'runs',
        window: 'calendar_month',
        limit: 3,
        ...body,
      });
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
        metric: 'runs',
        window: 'calendar_month',
        limit: 3,
        ...args.body,
      });
  };

  const generate = (agentId: string) => {
    return admin()
      .post(`/api/v1/agents/${agentId}/generate?wait=true`)
      .send({ messages: [{ role: 'user', content: 'hello' }] });
  };

  const withCapture = async (
    action: () => Promise<void>
  ): Promise<NaturaliEngineEvent[]> => {
    const captured: NaturaliEngineEvent[] = [];
    const handler = (event: NaturaliEngineEvent) => {
      if (event.type === 'quotas.exceeded') captured.push(event);
    };
    eventBus.on('naturali-engine:event', handler);
    try {
      await action();
    } finally {
      eventBus.off('naturali-engine:event', handler);
    }
    return captured;
  };

  describe('POST /api/v1/quotas', () => {
    test('201: a project runs quota reports its window count', async () => {
      const ctx = await fresh('runs-create');
      await seedRuns({
        projectInternalId: ctx.projectInternalId,
        generations: 1,
        toolExecutions: 1,
      });

      const res = await createProjectQuota(ctx);

      expect(res.status).toBe(201);
      expect(res.body.id).toBeDefined();
      expect(res.body).toMatchObject({
        metric: 'runs',
        scope: 'project',
        window: 'calendar_month',
        limit: 3,
      });
      expect(res.body.current_usage.count).toBe(2);
    });

    test('401 without a credential', async () => {
      const res = await testClient.post('/api/v1/quotas').send({
        scope: 'project',
        metric: 'runs',
        window: 'calendar_month',
        limit: 1,
      });
      expect(res.status).toBe(401);
    });

    test('400 for window current', async () => {
      const ctx = await fresh('runs-current');
      const res = await createProjectQuota(ctx, { window: 'current' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('400 for a fractional limit', async () => {
      const ctx = await fresh('runs-fraction');
      const res = await createProjectQuota(ctx, { limit: 1.5 });
      expect(res.status).toBe(400);
    });

    test.each(['agent', 'actor', 'api_key'])(
      '400 for scope %s',
      async (scope) => {
        const ctx = await fresh(`runs-scope-${scope}`);
        const res = await createProjectQuota(ctx, { scope });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
    );

    test('an organization runs quota takes monitor mode', async () => {
      const ctx = await fresh('runs-org-monitor-create');
      const organizationId = await createOrganization([ctx.projectPublicId]);
      const res = await createOrganizationQuota({
        organizationId,
        body: { mode: 'monitor' },
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        scope: 'organization',
        scope_ref: organizationId,
        mode: 'monitor',
        project_id: null,
      });
    });

    test('an organization storage quota still refuses monitor mode', async () => {
      const ctx = await fresh('runs-org-storage-monitor');
      const organizationId = await createOrganization([ctx.projectPublicId]);
      const res = await createOrganizationQuota({
        organizationId,
        body: { metric: 'storage_bytes', window: 'current', mode: 'monitor' },
      });
      expect(res.status).toBe(400);
    });

    test('403: a project credential writes no organization runs quota', async () => {
      const ctx = await fresh('runs-org-403');
      const organizationId = await createOrganization([ctx.projectPublicId]);
      const res = await createOrganizationQuota({
        organizationId,
        token: userToken,
      });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADMIN_CREDENTIAL_REQUIRED');
    });
  });

  describe('GET /api/v1/quotas/{quota_id}', () => {
    test('the count equals the rollup: distinct generations plus tool executions', async () => {
      const ctx = await fresh('runs-rollup');
      await seedRuns({
        projectInternalId: ctx.projectInternalId,
        generations: 2,
        toolExecutions: 3,
      });
      // A second event of one generation, and a generation-less completion:
      // neither is a run.
      const repeat = await seedUsageEvent({
        projectInternalId: ctx.projectInternalId,
      });
      const seeded = await db.UsageEvent.findOne({
        where: { projectId: ctx.projectInternalId, meterType: 'llm_tokens' },
        order: [['id', 'ASC']],
      });
      await db.UsageEvent.update(
        { generationPublicId: seeded!.generationPublicId },
        { where: { id: (repeat as unknown as { id: number }).id } }
      );
      await seedUsageEvent({ projectInternalId: ctx.projectInternalId });

      const quota = await createProjectQuota(ctx, { limit: 100 });
      expect(quota.status).toBe(201);
      const read = await admin().get(`/api/v1/quotas/${quota.body.id}`);
      const distinct = await admin().get(
        `/api/v1/usage/aggregate?project_id=${ctx.projectPublicId}` +
          `&group_by=meter_type&include=distinct&from=${monthStart()}`
      );
      expect(distinct.status).toBe(200);
      const toolBucket = (
        distinct.body.groups.data as Array<{
          key: string | null;
          event_count: number;
        }>
      ).find((bucket) => {
        return bucket.key === 'tool_execution';
      });

      expect(read.status).toBe(200);
      expect(read.body.current_usage.count).toBe(5);
      expect(read.body.current_usage.count).toBe(
        distinct.body.totals.distinct.generations + toolBucket!.event_count
      );
    });
  });

  describe('enforce', () => {
    test('a generation under the limit is admitted', async () => {
      const ctx = await fresh('runs-under');
      await seedRuns({
        projectInternalId: ctx.projectInternalId,
        generations: 2,
      });
      expect((await createProjectQuota(ctx)).status).toBe(201);

      const res = await generate(ctx.agentPublicId);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('completed');
    });

    test('429 QUOTA_EXCEEDED on a generation at the limit', async () => {
      const ctx = await fresh('runs-at-limit');
      await seedRuns({
        projectInternalId: ctx.projectInternalId,
        generations: 2,
        toolExecutions: 1,
      });
      const quota = await createProjectQuota(ctx);

      const res = await generate(ctx.agentPublicId);

      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe('QUOTA_EXCEEDED');
      expect(res.body.error.meta).toMatchObject({
        quota_id: quota.body.id,
        metric: 'runs',
        limit: 3,
        used: 3,
        window: 'calendar_month',
      });
    });

    test('429 QUOTA_EXCEEDED on a tool call at the limit, which meters nothing', async () => {
      const ctx = await fresh('runs-tool');
      const tool = await admin()
        .post('/api/v1/tools')
        .send({
          project_id: ctx.projectPublicId,
          name: 'runs-tool',
          type: 'http',
          execute: { url: `${toolUrl}/ok`, method: 'POST' },
        });
      expect(tool.status).toBe(201);
      await seedRuns({
        projectInternalId: ctx.projectInternalId,
        generations: 3,
      });
      expect((await createProjectQuota(ctx)).status).toBe(201);

      const res = await admin()
        .post(`/api/v1/tools/${tool.body.id}/call`)
        .send({});

      expect(res.status).toBe(429);
      expect(res.body.error.meta).toMatchObject({ metric: 'runs', used: 3 });
      const executions = await db.UsageEvent.count({
        where: {
          projectId: ctx.projectInternalId,
          meterType: 'tool_execution',
        },
      });
      expect(executions).toBe(0);
    });

    test('an organization breach is the registered refusal, naming no quota', async () => {
      const ctx = await fresh('runs-org-registered');
      const other = await fresh('runs-org-registered-other');
      const organizationId = await createOrganization([
        ctx.projectPublicId,
        other.projectPublicId,
      ]);
      await seedRuns({
        projectInternalId: other.projectInternalId,
        generations: 2,
        toolExecutions: 1,
      });
      declareOrganizationQuotaRefusals({
        refusals: {
          runs: {
            code: 'PLAN_LIMIT_REACHED',
            status: 403,
            hint: 'Move to a plan with more runs.',
            meta: { resource: 'runs' },
          },
        },
      });
      expect((await createOrganizationQuota({ organizationId })).status).toBe(
        201
      );

      const res = await generate(ctx.agentPublicId);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PLAN_LIMIT_REACHED');
      expect(res.body.error.hint).toBe('Move to a plan with more runs.');
      expect(res.body.error.meta).toMatchObject({
        resource: 'runs',
        metric: 'runs',
        limit: 3,
        used: 3,
      });
      expect(res.body.error.meta.quota_id).toBeUndefined();
    });

    test('an organization breach unregistered is 429 QUOTA_EXCEEDED', async () => {
      const ctx = await fresh('runs-org-unregistered');
      const organizationId = await createOrganization([ctx.projectPublicId]);
      await seedRuns({
        projectInternalId: ctx.projectInternalId,
        generations: 3,
      });
      expect((await createOrganizationQuota({ organizationId })).status).toBe(
        201
      );

      const res = await generate(ctx.agentPublicId);

      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe('QUOTA_EXCEEDED');
      expect(res.body.error.meta).toMatchObject({
        metric: 'runs',
        limit: 3,
        used: 3,
      });
      expect(res.body.error.meta.quota_id).toBeUndefined();
    });

    test("a project's own breach answers before its organization's", async () => {
      const ctx = await fresh('runs-both');
      const organizationId = await createOrganization([ctx.projectPublicId]);
      await seedRuns({
        projectInternalId: ctx.projectInternalId,
        generations: 3,
      });
      const projectQuota = await createProjectQuota(ctx);
      expect(projectQuota.status).toBe(201);
      expect((await createOrganizationQuota({ organizationId })).status).toBe(
        201
      );

      const res = await generate(ctx.agentPublicId);

      expect(res.status).toBe(429);
      expect(res.body.error.meta.quota_id).toBe(projectQuota.body.id);
    });

    test("a deleted project's runs this window still count toward its organization", async () => {
      const ctx = await fresh('runs-carry');
      const doomed = await fresh('runs-carry-deleted');
      const organizationId = await createOrganization([
        ctx.projectPublicId,
        doomed.projectPublicId,
      ]);
      const quota = await createOrganizationQuota({ organizationId });
      expect(quota.status).toBe(201);
      await seedRuns({
        projectInternalId: doomed.projectInternalId,
        generations: 2,
        toolExecutions: 1,
      });

      const removed = await admin().delete(
        `/api/v1/projects/${doomed.projectPublicId}?force=true`
      );
      expect(removed.status).toBe(204);

      const read = await admin().get(`/api/v1/quotas/${quota.body.id}`);
      expect(read.body.current_usage.count).toBe(3);
      const res = await generate(ctx.agentPublicId);
      expect(res.status).toBe(429);
    });

    test('a deletion stamped in a past window keeps the runs already carried', async () => {
      const kept = await fresh('runs-carry-kept');
      const late = await fresh('runs-carry-late');
      const organizationId = await createOrganization([
        kept.projectPublicId,
        late.projectPublicId,
      ]);
      const quota = await createOrganizationQuota({ organizationId });
      expect(quota.status).toBe(201);
      await seedRuns({
        projectInternalId: kept.projectInternalId,
        generations: 2,
      });
      await seedRuns({
        projectInternalId: late.projectInternalId,
        generations: 1,
      });
      const remove = async (ctx: Fresh) => {
        const removed = await admin().delete(
          `/api/v1/projects/${ctx.projectPublicId}?force=true`
        );
        expect(removed.status).toBe(204);
      };

      await remove(kept);
      await stampedLastMonth(() => {
        return remove(late);
      });

      const read = await admin().get(`/api/v1/quotas/${quota.body.id}`);
      expect(read.body.current_usage.count).toBe(2);
    });
  });

  describe('monitor', () => {
    test('an organization breach admits the run and fires once in its project', async () => {
      const ctx = await fresh('runs-org-monitor');
      const organizationId = await createOrganization([ctx.projectPublicId]);
      await seedRuns({
        projectInternalId: ctx.projectInternalId,
        generations: 3,
      });
      const quota = await createOrganizationQuota({
        organizationId,
        body: { mode: 'monitor' },
      });
      expect(quota.status).toBe(201);

      const captured = await withCapture(async () => {
        expect((await generate(ctx.agentPublicId)).status).toBe(200);
        expect((await generate(ctx.agentPublicId)).status).toBe(200);
      });

      expect(captured).toHaveLength(1);
      expect(captured[0].projectId).toBe(ctx.projectInternalId);
      expect(captured[0].data).toMatchObject({
        id: quota.body.id,
        scope: 'organization',
        scope_ref: organizationId,
        limit: 3,
      });

      const audit = await admin().get('/api/v1/audit-log').query({
        project_id: ctx.projectPublicId,
        action: 'quotas:MonitorBreach',
        outcome: 'success',
      });
      expect(audit.status).toBe(200);
      expect(audit.body.data).toHaveLength(1);
    });
  });
});
