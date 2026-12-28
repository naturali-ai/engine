import { db } from 'src/db';

import {
  ACTOR_TOKEN_TEST_AUDIENCE,
  withActorTokens,
} from '../../fixtures/actorTokenEnv';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { freshProjectAndAgent } from '../../fixtures/quotaSeed';
import {
  startStubChatProvider,
  type StubChatProvider,
  stubCompletion,
} from '../../fixtures/stubChatProvider';
import { authenticatedTestClient } from '../../testClient';

/**
 * A quota with `scope: actor_group` holds every call made in a group's context
 * to one budget, whichever member made it. Each turn spends 60 tokens, so a
 * limit of 100 admits a group's first two turns and refuses its third.
 */

const TURN_TOKENS = 60;
const LIMIT = 100;

type Ctx = Awaited<ReturnType<typeof freshProjectAndAgent>>;

describe('quotas scoped to an actor group', () => {
  let adminToken: string;
  let stub: StubChatProvider;

  const api = () => {
    return authenticatedTestClient(adminToken);
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'groupquota',
      policyActions: [],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    stub = await startStubChatProvider({
      reply: (request) => {
        return stubCompletion({
          model: request.model,
          usage: {
            prompt_tokens: TURN_TOKENS - 10,
            completion_tokens: 10,
            total_tokens: TURN_TOKENS,
          },
        });
      },
    });
  });

  afterAll(async () => {
    await stub.close();
  });

  const fresh = (name: string): Promise<Ctx> => {
    return freshProjectAndAgent({ adminToken, name, baseUrl: stub.baseUrl });
  };

  const created = async (path: string, body: object): Promise<string> => {
    const res = await api().post(`/api/v1/${path}`).send(body);
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const createActor = (ctx: Ctx) => {
    return created('actors', { project_id: ctx.projectPublicId, name: 'p' });
  };

  const createGroup = async (ctx: Ctx, members: string[]) => {
    const group = await created('actor-groups', {
      project_id: ctx.projectPublicId,
      name: 'group',
    });
    for (const actor of members) {
      const res = await api()
        .put(`/api/v1/actor-groups/${group}/members/${actor}`)
        .send({ role: 'member' });
      expect(res.status).toBe(200);
    }
    return group;
  };

  const groupQuota = (ctx: Ctx, body: object = {}) => {
    return created('quotas', {
      project_id: ctx.projectPublicId,
      scope: 'actor_group',
      metric: 'tokens',
      window: 'calendar_month',
      limit: LIMIT,
      ...body,
    });
  };

  /** One turn of `actor`, in `group` when given, in a session of its own. */
  const turn = async (ctx: Ctx, args: { actor: string; group?: string }) => {
    const session = await created('sessions', {
      agent_id: ctx.agentPublicId,
      actor_id: args.actor,
      ...(args.group ? { actor_group_id: args.group } : {}),
    });
    await created(`sessions/${session}/messages`, { message: 'hello' });
    return api()
      .post(`/api/v1/sessions/${session}/generate?wait=true`)
      .send({});
  };

  const admitted = async (ctx: Ctx, args: Parameters<typeof turn>[1]) => {
    const res = await turn(ctx, args);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('completed');
  };

  const refused = async (
    ctx: Ctx,
    args: Parameters<typeof turn>[1] & { quota: string }
  ) => {
    const res = await turn(ctx, args);
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      meta: { quota_id: args.quota },
    });
  };

  const currentUsage = async (quota: string) => {
    const res = await api().get(`/api/v1/quotas/${quota}`);
    expect(res.status).toBe(200);
    return res.body.current_usage;
  };

  test("sums every member's usage in the group", async () => {
    const ctx = await fresh('groupquota-sum');
    const [ana, bia] = [await createActor(ctx), await createActor(ctx)];
    const group = await createGroup(ctx, [ana, bia]);
    const quota = await groupQuota(ctx, { scope_ref: group });

    await admitted(ctx, { actor: ana, group });
    await admitted(ctx, { actor: bia, group });

    expect((await currentUsage(quota)).count).toBe(2 * TURN_TOKENS);
    await refused(ctx, { actor: ana, group, quota });
    await refused(ctx, { actor: bia, group, quota });
  });

  test("a member of two groups spends each group's budget apart", async () => {
    const ctx = await fresh('groupquota-two');
    const ana = await createActor(ctx);
    const one = await createGroup(ctx, [ana]);
    const two = await createGroup(ctx, [ana]);
    // One budget per group, and no total to report.
    const quota = await groupQuota(ctx);

    await admitted(ctx, { actor: ana, group: one });
    await admitted(ctx, { actor: ana, group: one });
    await refused(ctx, { actor: ana, group: one, quota });

    await admitted(ctx, { actor: ana, group: two });
    expect(await currentUsage(quota)).toBeNull();
  });

  test('a scope_ref holds no other group', async () => {
    const ctx = await fresh('groupquota-ref');
    const ana = await createActor(ctx);
    const held = await createGroup(ctx, [ana]);
    const free = await createGroup(ctx, [ana]);
    await groupQuota(ctx, { scope_ref: held, limit: 1 });

    await admitted(ctx, { actor: ana, group: free });
    await admitted(ctx, { actor: ana, group: free });
  });

  test('usage outside any group counts toward none', async () => {
    const ctx = await fresh('groupquota-outside');
    const ana = await createActor(ctx);
    const group = await createGroup(ctx, [ana]);
    const quota = await groupQuota(ctx, { scope_ref: group });

    for (let i = 0; i < 3; i += 1) await admitted(ctx, { actor: ana });

    expect((await currentUsage(quota)).count).toBe(0);
    await admitted(ctx, { actor: ana, group });
  });

  test("a removed member's usage stays in the group's total", async () => {
    const ctx = await fresh('groupquota-removed');
    const [ana, bia] = [await createActor(ctx), await createActor(ctx)];
    const group = await createGroup(ctx, [ana, bia]);
    const quota = await groupQuota(ctx, { scope_ref: group });

    await admitted(ctx, { actor: ana, group });
    await admitted(ctx, { actor: ana, group });
    const removal = await api().delete(
      `/api/v1/actor-groups/${group}/members/${ana}`
    );
    expect(removal.status).toBe(204);

    await refused(ctx, { actor: bia, group, quota });
    // Outside the group the removed member spends none of its budget.
    await admitted(ctx, { actor: ana });
    expect((await currentUsage(quota)).count).toBe(2 * TURN_TOKENS);
  });

  test('names the actor quota over the group quota, and the group over the agent', async () => {
    const ctx = await fresh('groupquota-rank');
    const ana = await createActor(ctx);
    const group = await createGroup(ctx, [ana]);
    await groupQuota(ctx, { scope: 'agent', limit: 1 });
    const quota = await groupQuota(ctx, { limit: 1 });

    await admitted(ctx, { actor: ana, group });
    await refused(ctx, { actor: ana, group, quota });
    const actorQuota = await groupQuota(ctx, { scope: 'actor', limit: 1 });
    await refused(ctx, { actor: ana, group, quota: actorQuota });
  });

  test('a turn records its group on the generation and on its events', async () => {
    const ctx = await fresh('groupquota-record');
    const ana = await createActor(ctx);
    const group = await createGroup(ctx, [ana]);
    await admitted(ctx, { actor: ana, group });

    const where = { projectId: ctx.projectInternalId };
    const generations = await db.Generation.findAll({ where });
    const events = await db.UsageEvent.findAll({
      where: { ...where, meterType: 'llm_tokens' },
    });
    expect(
      [...generations, ...events].map((row) => {
        return row.actorGroupPublicId;
      })
    ).toEqual([group, group]);
  });

  test('an ingest under a group token meters its embeddings in the group', async () => {
    await withActorTokens(async () => {
      const ctx = await fresh('groupquota-ingest');
      const ana = await createActor(ctx);
      const group = await createGroup(ctx, [ana]);
      const policy = await created('policies', {
        name: 'groupquota-ingest',
        document: {
          statement: [{ effect: 'Allow', action: ['documents:*', 'files:*'] }],
        },
      });
      const token = await api()
        .post('/api/v1/actor-tokens')
        .send({
          actor_id: ana,
          actor_group_id: group,
          audience: ACTOR_TOKEN_TEST_AUDIENCE,
          policy_ids: [policy],
        });
      expect(token.status).toBe(201);
      const upload = await api()
        .post('/api/v1/files/upload')
        .attach('file', Buffer.from('a note'), {
          filename: 'note.txt',
          contentType: 'text/plain',
        })
        .field('project_id', ctx.projectPublicId);
      expect(upload.status).toBe(201);
      const file = upload.body.id;
      const res = await authenticatedTestClient(token.body.access_token)
        .post('/api/v1/documents/ingest?wait=true')
        .send({
          project_id: ctx.projectPublicId,
          file_id: file,
          actor_id: ana,
        });
      expect(res.status).toBe(201);

      const events = await db.UsageEvent.findAll({
        where: { projectId: ctx.projectInternalId, source: 'embedding' },
      });
      expect(events.length).toBeGreaterThan(0);
      for (const event of events) {
        expect(event.actorGroupPublicId).toBe(group);
      }
    });
  });

  test.each([
    ['requests', { metric: 'requests' }],
    ['runs', { metric: 'runs' }],
  ])('is not valid for metric %s', async (_name, body) => {
    const ctx = await fresh('groupquota-metric');
    const res = await api()
      .post('/api/v1/quotas')
      .send({
        project_id: ctx.projectPublicId,
        scope: 'actor_group',
        window: 'calendar_month',
        limit: 1,
        ...body,
      });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain('is not valid for metric');
  });

  test('a formation declares one on a group of the same template', async () => {
    const ctx = await fresh('groupquota-formation');
    const res = await api()
      .post('/api/v1/formations')
      .send({
        project_id: ctx.projectPublicId,
        name: 'group plan',
        template: {
          resources: {
            Clinic: { type: 'actor_group', properties: { name: 'Clinic' } },
            Plan: {
              type: 'quota',
              properties: {
                scope: 'actor_group',
                scope_ref: { ref: 'Clinic' },
                metric: 'tokens',
                window: 'calendar_month',
                limit: LIMIT,
              },
            },
          },
        },
      });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('active');

    const groups = await api()
      .get('/api/v1/actor-groups')
      .query({ project_id: ctx.projectPublicId });
    const quotas = await api()
      .get('/api/v1/quotas')
      .query({ project_id: ctx.projectPublicId });
    expect(quotas.body.data).toHaveLength(1);
    expect(quotas.body.data[0]).toMatchObject({
      scope: 'actor_group',
      scope_ref: groups.body.data[0].id,
    });
  });

  test("refuses another project's group as scope_ref", async () => {
    const [ctx, other] = [
      await fresh('groupquota-here'),
      await fresh('groupquota-there'),
    ];
    const group = await createGroup(other, []);
    const res = await api().post('/api/v1/quotas').send({
      project_id: ctx.projectPublicId,
      scope: 'actor_group',
      scope_ref: group,
      metric: 'tokens',
      window: 'calendar_month',
      limit: 1,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain('an actor group');
  });
});
