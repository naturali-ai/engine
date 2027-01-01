import { db } from 'src/db';
import { declareOrganizationQuotaRefusals } from 'src/errors';
import { eventBus, type NaturaliEngineEvent } from 'src/lib/eventBus';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { freshProjectAndAgent, seedUsageEvent } from '../../fixtures/quotaSeed';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * `count_searches` on a `runs` quota: one run per direct knowledge search,
 * and none for a search a tool call makes, which the call already counts.
 */

type Fresh = Awaited<ReturnType<typeof freshProjectAndAgent>>;

describe('Quotas — searches as runs', () => {
  let adminToken: string;
  let userToken: string;
  let noPermToken: string;
  let ownerId: string;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'searchruns',
      policyActions: ['knowledge:SearchKnowledge'],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    noPermToken = setup.noPermToken as string;
    ownerId = setup.userId;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    declareOrganizationQuotaRefusals({ refusals: {} });
  });

  const fresh = (name: string): Promise<Fresh> => {
    return freshProjectAndAgent({ adminToken, name });
  };

  const search = (ctx: Fresh, body: Record<string, unknown> = {}) => {
    return admin()
      .post('/api/v1/knowledge/search')
      .send({ project_id: ctx.projectPublicId, query: 'hello', ...body });
  };

  const createQuota = async (
    ctx: Fresh,
    body: Record<string, unknown> = {}
  ) => {
    const res = await admin()
      .post('/api/v1/quotas')
      .send({
        project_id: ctx.projectPublicId,
        scope: 'project',
        metric: 'runs',
        window: 'calendar_month',
        limit: 2,
        count_searches: true,
        ...body,
      });
    expect(res.status).toBe(201);
    return res.body as { id: string; count_searches: boolean };
  };

  const createOrganization = async (projects: string[]): Promise<string> => {
    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: `Search pool ${projects[0]}`, owner_id: ownerId });
    expect(organization.status).toBe(201);
    for (const project of projects) {
      const added = await admin().put(
        `/api/v1/organizations/${organization.body.id}/projects/${project}`
      );
      expect(added.status).toBe(204);
    }
    return organization.body.id;
  };

  const createOrganizationQuota = async (
    organizationId: string,
    body: Record<string, unknown> = {}
  ) => {
    const res = await admin()
      .post('/api/v1/quotas')
      .send({
        scope: 'organization',
        scope_ref: organizationId,
        metric: 'runs',
        window: 'calendar_month',
        limit: 2,
        count_searches: true,
        ...body,
      });
    expect(res.status).toBe(201);
    expect(res.body.count_searches).toBe(true);
    return res.body.id as string;
  };

  const countOf = async (quotaId: string): Promise<number> => {
    const read = await admin().get(`/api/v1/quotas/${quotaId}`);
    expect(read.status).toBe(200);
    return read.body.current_usage.count;
  };

  const buckets = async (ctx: Fresh) => {
    const res = await admin().get(
      `/api/v1/usage/aggregate?project_id=${ctx.projectPublicId}` +
        '&group_by=meter_type&include=distinct'
    );
    expect(res.status).toBe(200);
    const events = Object.fromEntries(
      (res.body.groups.data as Array<{ key: string; event_count: number }>).map(
        (bucket) => {
          return [bucket.key, bucket.event_count];
        }
      )
    );
    return { events, generations: res.body.totals.distinct.generations };
  };

  const meteredSearches = (ctx: Fresh): Promise<number> => {
    return db.UsageEvent.count({
      where: {
        projectId: ctx.projectInternalId,
        meterType: 'knowledge_search',
      },
    });
  };

  const seedSearches = async (ctx: Fresh, count: number): Promise<void> => {
    for (let i = 0; i < count; i += 1) {
      await seedUsageEvent({
        projectInternalId: ctx.projectInternalId,
        meterType: 'knowledge_search',
      });
    }
  };

  const searchTool = async (ctx: Fresh): Promise<string> => {
    const tool = await admin()
      .post('/api/v1/tools')
      .send({
        project_id: ctx.projectPublicId,
        name: 'kb',
        type: 'builtin',
        actions: ['search-knowledge'],
      });
    expect(tool.status).toBe(201);
    return tool.body.id;
  };

  describe('the knowledge_search meter', () => {
    test('a search meters one unpriced event naming no generation', async () => {
      const ctx = await fresh('search-metered');

      expect((await search(ctx)).status).toBe(200);

      const { events, generations } = await buckets(ctx);
      expect(events.knowledge_search).toBe(1);
      expect(events.tool_execution).toBeUndefined();
      expect(generations).toBe(0);
      const listed = await admin().get(
        '/api/v1/usage/events?meter_type=knowledge_search'
      );
      expect(listed.status).toBe(200);
      const own = (listed.body.data as Array<{ project_id: string }>).filter(
        (event) => {
          return event.project_id === ctx.projectPublicId;
        }
      );
      expect(own).toHaveLength(1);
      expect(own[0]).toMatchObject({
        project_id: ctx.projectPublicId,
        meter_type: 'knowledge_search',
        cost_usd: null,
        generation_id: null,
        tool_id: null,
        outcome: null,
      });
    });

    test('a search by filters alone is metered too', async () => {
      const ctx = await fresh('search-filters');
      const res = await search(ctx, {
        query: undefined,
        document_paths: ['/docs/'],
      });
      expect(res.status).toBe(200);
      expect(await meteredSearches(ctx)).toBe(1);
    });

    test('a search of several projects is metered in the first, by public id', async () => {
      const one = await fresh('search-many-one');
      const two = await fresh('search-many-two');
      const policy = await admin()
        .post('/api/v1/policies')
        .send({
          document: {
            statement: [
              {
                effect: 'Allow',
                action: ['knowledge:SearchKnowledge'],
                resource: [one, two].map((ctx) => {
                  return `srn:project/${ctx.projectPublicId}`;
                }),
              },
            ],
          },
        });
      expect(policy.status).toBe(201);
      const user = await admin()
        .post('/api/v1/users')
        .send({ username: 'searchmany', password: 'searchmanypass' });
      await admin()
        .put(`/api/v1/users/${user.body.id}/policies`)
        .send({ policy_ids: [policy.body.id] });
      const login = await testClient
        .post('/api/v1/users/login')
        .send({ username: 'searchmany', password: 'searchmanypass' });

      const res = await authenticatedTestClient(login.body.token)
        .post('/api/v1/knowledge/search')
        .send({ document_paths: ['/docs/'] });

      expect(res.status).toBe(200);
      const [first, second] = [one, two].sort((a, b) => {
        return a.projectPublicId < b.projectPublicId ? -1 : 1;
      });
      expect(await meteredSearches(first)).toBe(1);
      expect(await meteredSearches(second)).toBe(0);
    });

    test('a search naming no project is not metered', async () => {
      const before = await db.UsageEvent.count({
        where: { meterType: 'knowledge_search' },
      });
      const res = await admin()
        .post('/api/v1/knowledge/search')
        .send({ query: 'hello' });
      expect(res.status).toBe(200);
      const after = await db.UsageEvent.count({
        where: { meterType: 'knowledge_search' },
      });
      expect(after).toBe(before);
    });

    test('a refused search is not metered', async () => {
      const ctx = await fresh('search-refused');
      const body = { project_id: ctx.projectPublicId, query: 'hello' };
      const anonymous = await testClient
        .post('/api/v1/knowledge/search')
        .send(body);
      expect(anonymous.status).toBe(401);
      const denied = await authenticatedTestClient(noPermToken)
        .post('/api/v1/knowledge/search')
        .send(body);
      expect(denied.status).toBe(403);
      const invalid = await search(ctx, { query: undefined });
      expect(invalid.status).toBe(400);
      expect(await meteredSearches(ctx)).toBe(0);
    });

    test('a search a tool call makes is the tool call alone', async () => {
      const ctx = await fresh('search-tool');
      const quota = await createQuota(ctx, { limit: 10 });
      const toolId = await searchTool(ctx);

      const res = await admin()
        .post(`/api/v1/tools/${toolId}/call`)
        .send({ action: 'search-knowledge', input: { query: 'hello' } });

      expect(res.status).toBe(200);
      const { events } = await buckets(ctx);
      expect(events.tool_execution).toBe(1);
      expect(events.knowledge_search).toBeUndefined();
      expect(await countOf(quota.id)).toBe(1);
    });

    test('a search whose event cannot be written still answers', async () => {
      const ctx = await fresh('search-unwritten');
      const logged = jest.spyOn(console, 'error').mockImplementation();
      jest
        .spyOn(db.UsageEvent, 'findOrCreate')
        .mockRejectedValueOnce(new Error('meter down'));

      const res = await search(ctx, {
        query: undefined,
        document_paths: ['/docs/'],
      });

      expect(res.status).toBe(200);
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining('meterKnowledgeSearch'),
        expect.anything()
      );
      expect(await meteredSearches(ctx)).toBe(0);
    });
  });

  describe('a runs quota without count_searches', () => {
    test('counts no search and refuses none', async () => {
      const ctx = await fresh('search-uncounted');
      const quota = await createQuota(ctx, { count_searches: undefined });
      expect(quota.count_searches).toBe(false);
      await seedSearches(ctx, 3);
      expect(await countOf(quota.id)).toBe(0);

      for (let i = 0; i < 3; i += 1) {
        await seedUsageEvent({
          projectInternalId: ctx.projectInternalId,
          meterType: 'tool_execution',
        });
      }
      expect(await countOf(quota.id)).toBe(3);
      expect((await search(ctx)).status).toBe(200);
    });
  });

  describe('a runs quota with count_searches', () => {
    test('counts each search and refuses the one past the limit', async () => {
      const ctx = await fresh('search-enforce');
      const quota = await createQuota(ctx);
      expect(quota.count_searches).toBe(true);

      expect((await search(ctx)).status).toBe(200);
      expect((await search(ctx)).status).toBe(200);
      expect(await countOf(quota.id)).toBe(2);
      const refused = await search(ctx);

      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('QUOTA_EXCEEDED');
      expect(refused.body.error.meta).toMatchObject({
        quota_id: quota.id,
        metric: 'runs',
        limit: 2,
        used: 2,
        window: 'calendar_month',
      });
      expect(await meteredSearches(ctx)).toBe(2);
    });

    test('searches take the runs a generation would', async () => {
      const ctx = await fresh('search-then-generate');
      await createQuota(ctx);
      await seedSearches(ctx, 2);

      const res = await admin()
        .post(`/api/v1/agents/${ctx.agentPublicId}/generate?wait=true`)
        .send({ messages: [{ role: 'user', content: 'hello' }] });

      expect(res.status).toBe(429);
      expect(res.body.error.meta).toMatchObject({ metric: 'runs', used: 2 });
    });

    test('an organization breach is the registered refusal, over every project', async () => {
      const ctx = await fresh('search-org');
      const other = await fresh('search-org-other');
      const organizationId = await createOrganization([
        ctx.projectPublicId,
        other.projectPublicId,
      ]);
      await seedSearches(other, 2);
      await createOrganizationQuota(organizationId);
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

      const res = await search(ctx);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PLAN_LIMIT_REACHED');
      expect(res.body.error.meta).toMatchObject({
        resource: 'runs',
        limit: 2,
        used: 2,
      });
      expect(res.body.error.meta.quota_id).toBeUndefined();
    });

    test('a monitor breach lets the search through and fires once', async () => {
      const ctx = await fresh('search-monitor');
      const quota = await createQuota(ctx, { mode: 'monitor' });
      await seedSearches(ctx, 2);
      const fired: NaturaliEngineEvent[] = [];
      const handler = (event: NaturaliEngineEvent) => {
        if (event.type === 'quotas.exceeded') fired.push(event);
      };
      eventBus.on('naturali-engine:event', handler);
      try {
        expect((await search(ctx)).status).toBe(200);
        expect((await search(ctx)).status).toBe(200);
      } finally {
        eventBus.off('naturali-engine:event', handler);
      }
      expect(fired).toHaveLength(1);
      expect(fired[0].data).toMatchObject({ id: quota.id });
    });

    test("a deleted project's searches this window still count", async () => {
      const kept = await fresh('search-carry');
      const doomed = await fresh('search-carry-deleted');
      const organizationId = await createOrganization([
        kept.projectPublicId,
        doomed.projectPublicId,
      ]);
      const quotaId = await createOrganizationQuota(organizationId, {
        limit: 10,
      });
      await seedSearches(doomed, 2);

      const removed = await admin().delete(
        `/api/v1/projects/${doomed.projectPublicId}?force=true`
      );

      expect(removed.status).toBe(204);
      expect(await countOf(quotaId)).toBe(2);
    });
  });

  describe('writing count_searches', () => {
    test('PATCH turns it on and off, over the whole open window', async () => {
      const ctx = await fresh('search-patch');
      const quota = await createQuota(ctx, { count_searches: false });
      await seedSearches(ctx, 2);
      expect((await search(ctx)).status).toBe(200);

      const on = await admin()
        .patch(`/api/v1/quotas/${quota.id}`)
        .send({ count_searches: true });
      expect(on.status).toBe(200);
      expect(on.body).toMatchObject({ count_searches: true, limit: 2 });
      expect(on.body.current_usage.count).toBe(3);
      expect((await search(ctx)).status).toBe(429);

      const fired = await db.Quota.findOne({ where: { publicId: quota.id } });
      expect(fired?.firedWindowKey).not.toBeNull();

      const off = await admin()
        .patch(`/api/v1/quotas/${quota.id}`)
        .send({ count_searches: false });
      expect(off.status).toBe(200);
      expect(off.body.current_usage.count).toBe(0);
      expect((await search(ctx)).status).toBe(200);
      const reset = await db.Quota.findOne({ where: { publicId: quota.id } });
      expect(reset?.firedWindowKey).toBeNull();
    });

    test('two runs quotas differing in it alone are one quota', async () => {
      const ctx = await fresh('search-conflict');
      await createQuota(ctx);
      const res = await admin().post('/api/v1/quotas').send({
        project_id: ctx.projectPublicId,
        scope: 'project',
        metric: 'runs',
        window: 'calendar_month',
        limit: 5,
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('QUOTA_CONFLICT');
    });

    test('400 on any other metric, at create and at update', async () => {
      const ctx = await fresh('search-metric');
      const body = {
        project_id: ctx.projectPublicId,
        scope: 'project',
        metric: 'requests',
        window: 'calendar_month',
        limit: 1000,
      };
      const refused = await admin()
        .post('/api/v1/quotas')
        .send({ ...body, count_searches: true });
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe('VALIDATION_FAILED');

      const created = await admin().post('/api/v1/quotas').send(body);
      expect(created.status).toBe(201);
      const updated = await admin()
        .patch(`/api/v1/quotas/${created.body.id}`)
        .send({ count_searches: true });
      expect(updated.status).toBe(400);
      expect(updated.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('403: a caller without quotas:UpdateQuota cannot turn it on', async () => {
      const ctx = await fresh('search-403');
      const quota = await createQuota(ctx, { count_searches: false });
      const res = await authenticatedTestClient(userToken)
        .patch(`/api/v1/quotas/${quota.id}`)
        .send({ count_searches: true });
      expect(res.status).toBe(403);
    });
  });
});
