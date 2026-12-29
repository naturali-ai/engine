import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { freshProjectAndAgent } from '../../fixtures/quotaSeed';
import {
  startStubChatProvider,
  type StubChatProvider,
  stubCompletion,
} from '../../fixtures/stubChatProvider';
import { authenticatedTestClient } from '../../testClient';

/**
 * A plan's token quota holds its subscriber's turns. Each spends 60 tokens, so
 * a limit of 100 admits two and refuses the third.
 */

const TURN_TOKENS = 60;
const LIMIT = 100;
const NOTHING = { quotas: [], policy_ids: [] };

type Ctx = Awaited<ReturnType<typeof freshProjectAndAgent>>;
type Who = { actor: string; group?: string };

describe("a plan's token quota", () => {
  let adminToken: string;
  let stub: StubChatProvider;

  const api = () => {
    return authenticatedTestClient(adminToken);
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'subtokens',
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

  const created = async (path: string, body: object): Promise<string> => {
    const res = await api().post(`/api/v1/${path}`).send(body);
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const fresh = (name: string): Promise<Ctx> => {
    return freshProjectAndAgent({ adminToken, name, baseUrl: stub.baseUrl });
  };

  const createActor = (ctx: Ctx) => {
    return created('actors', { project_id: ctx.projectPublicId, name: 'p' });
  };

  const createGroup = async (ctx: Ctx, actor: string) => {
    const group = await created('actor-groups', {
      project_id: ctx.projectPublicId,
      name: 'clinic',
    });
    const res = await api()
      .put(`/api/v1/actor-groups/${group}/members/${actor}`)
      .send({ role: 'member' });
    expect(res.status).toBe(200);
    return group;
  };

  const subscribe = async (ctx: Ctx, subscriber: object): Promise<string> => {
    const quota = { metric: 'tokens', window: 'calendar_month', limit: LIMIT };
    const plan = await created('plans', {
      project_id: ctx.projectPublicId,
      name: 'tokens',
      states: {
        active: { quotas: [quota], policy_ids: [] },
        past_due: NOTHING,
        ended: NOTHING,
      },
    });
    const res = await api()
      .post('/api/v1/subscriptions/events')
      .send({
        project_id: ctx.projectPublicId,
        external_reference: 'ref',
        event_id: 'event',
        occurred_at: new Date().toISOString(),
        plan_id: plan,
        status: 'active',
        ...subscriber,
      });
    expect(res.status).toBe(200);
    return res.body.subscription.id;
  };

  const turn = async (ctx: Ctx, who: Who) => {
    const session = await created('sessions', {
      agent_id: ctx.agentPublicId,
      actor_id: who.actor,
      ...(who.group ? { actor_group_id: who.group } : {}),
    });
    await created(`sessions/${session}/messages`, { message: 'hello' });
    const res = await api()
      .post(`/api/v1/sessions/${session}/generate?wait=true`)
      .send({});
    return res;
  };

  const statuses = async (ctx: Ctx, who: Who, turns: number) => {
    const seen: number[] = [];
    for (let i = 0; i < turns; i += 1) seen.push((await turn(ctx, who)).status);
    return seen;
  };

  test("holds a group's turns, and no turn outside it", async () => {
    const ctx = await fresh('subtokens-group');
    const actor = await createActor(ctx);
    const group = await createGroup(ctx, actor);
    const id = await subscribe(ctx, { actor_group_id: group });

    expect(await statuses(ctx, { actor, group }, 2)).toEqual([200, 200]);
    const refused = await turn(ctx, { actor, group });
    expect(refused.status).toBe(429);
    expect(refused.headers['retry-after']).toBeDefined();
    expect(refused.body.error).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      meta: { subscription_id: id, metric: 'tokens', limit: LIMIT },
    });
    expect(await statuses(ctx, { actor }, 1)).toEqual([200]);
  });

  test("holds an actor's turns, counting none of its group's", async () => {
    const ctx = await fresh('subtokens-actor');
    const actor = await createActor(ctx);
    const group = await createGroup(ctx, actor);
    await subscribe(ctx, { actor_id: actor });

    expect(await statuses(ctx, { actor, group }, 3)).toEqual([200, 200, 200]);
    expect(await statuses(ctx, { actor }, 3)).toEqual([200, 200, 429]);
  });
});
