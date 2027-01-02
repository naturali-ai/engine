import { db } from 'src/db';
import { eventBus, type NaturaliEngineEvent } from 'src/lib/eventBus';

import {
  ACTOR_TOKEN_TEST_AUDIENCE,
  withActorTokens,
} from '../../fixtures/actorTokenEnv';
import { joinActors } from '../../fixtures/actorUnions';
import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { proposeCalls } from '../../fixtures/scriptedModel';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * A subscription follows its gateway's events, whatever their order, and the
 * plan's state it is in applies to the subscriber's next check.
 */

type Body = Record<string, unknown>;

const EVENTS = '/api/v1/subscriptions/events';
const DAY = 24 * 60 * 60;
const NOTHING = { quotas: [], policy_ids: [] };

/** An instant `seconds` before now. */
const ago = (seconds: number): string => {
  return new Date(Date.now() - seconds * 1000).toISOString();
};

const cases = (limit: number, extra: Body = {}) => {
  return {
    metric: 'units',
    unit: 'case',
    window: 'calendar_month',
    limit,
    ...extra,
  };
};

describe('Subscriptions', () => {
  let setup: Awaited<ReturnType<typeof setupProjectWithUsers>>;
  let sequence = 0;

  const next = (prefix: string) => {
    sequence += 1;
    return `${prefix}-${sequence}`;
  };

  const admin = () => {
    return authenticatedTestClient(setup.adminToken);
  };

  const created = async (path: string, body: Body): Promise<string> => {
    const res = await admin()
      .post(`/api/v1/${path}`)
      .send({ project_id: setup.projectId, ...body });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const createActor = () => {
    return created('actors', { name: 'person' });
  };

  const createGroup = async (members: string[] = []) => {
    const group = await created('actor-groups', { name: 'clinic' });
    for (const actor of members) {
      const res = await admin()
        .put(`/api/v1/actor-groups/${group}/members/${actor}`)
        .send({ role: 'member' });
      expect(res.status).toBe(200);
    }
    return group;
  };

  const createPlan = (states: Body = {}, body: Body = {}) => {
    return created('plans', {
      name: 'Clinic',
      states: {
        active: NOTHING,
        past_due: NOTHING,
        ended: NOTHING,
        ...states,
      },
      ...body,
    });
  };

  const send = (body: Body) => {
    return admin()
      .post(EVENTS)
      .send({
        project_id: setup.projectId,
        id: next('event'),
        occurred_at: ago(60),
        status: 'active',
        ...body,
      });
  };

  const applied = async (body: Body) => {
    const res = await send(body);
    expect(res.body).toMatchObject({ outcome: 'applied' });
    expect(res.status).toBe(200);
    return res.body.subscription;
  };

  /** What one subscriber's events all name. */
  const subscriber = async (body: Body = {}) => {
    return {
      external_reference: next('ref'),
      actor_id: await createActor(),
      plan_id: await createPlan(),
      ...body,
    };
  };

  const read = async (id: string) => {
    const res = await admin().get(`/api/v1/subscriptions/${id}`);
    expect(res.status).toBe(200);
    return res.body;
  };

  const refused = async (body: Body, field?: string) => {
    const res = await send(body);
    expect(res.status).toBe(400);
    if (field) {
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(res.body.error.meta)).toContain(`"${field}"`);
    }
    return res.body.error;
  };

  const allowance = async (query: Body) => {
    const res = await admin()
      .get('/api/v1/quotas/units')
      .query({ project_id: setup.projectId, unit: 'case', ...query });
    expect(res.status).toBe(200);
    return res.body;
  };

  const reportCase = (body: Body) => {
    return admin()
      .post('/api/v1/quotas/units')
      .send({
        project_id: setup.projectId,
        unit: 'case',
        idempotency_key: next('case'),
        ...body,
      });
  };

  const actorClient = async (args: { actor: string; group?: string }) => {
    const policy = await created('policies', {
      document: {
        statement: [
          {
            effect: 'Allow',
            action: ['subscriptions:*', 'actors:GetActor'],
          },
        ],
      },
    });
    const res = await admin()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: args.actor,
        audience: ACTOR_TOKEN_TEST_AUDIENCE,
        policy_ids: [policy],
        ...(args.group ? { actor_group_id: args.group } : {}),
      });
    expect(res.status).toBe(201);
    return authenticatedTestClient(res.body.access_token);
  };

  beforeAll(async () => {
    setup = await setupProjectWithUsers({
      prefix: 'subscriptions',
      policyActions: ['subscriptions:*'],
    });
  });

  describe('events', () => {
    test('the first of a reference creates it, and GET answers the same', async () => {
      const base = await subscriber();
      const start = ago(DAY);
      const end = new Date(Date.now() + 29 * DAY * 1000).toISOString();

      const subscription = await applied({
        ...base,
        current_period_start: start,
        current_period_end: end,
      });

      expect(subscription).toMatchObject({
        id: expect.stringMatching(/^sub_/),
        srn: `srn:project/${setup.projectId}/subscription/${subscription.id}`,
        project_id: setup.projectId,
        ...base,
        actor_group_id: null,
        status: 'active',
        plan_state: 'active',
        past_due_since: null,
        current_period_start: start,
        current_period_end: end,
        ends_at: null,
      });
      expect(await read(subscription.id)).toEqual(subscription);
    });

    test.each([
      ['active', 'active'],
      ['past_due', 'past_due'],
      ['paused', 'ended'],
      ['ended', 'ended'],
    ])('%s puts the subscriber under %s', async (status, planState) => {
      const base = await subscriber();
      await applied({ ...base, occurred_at: ago(120) });

      expect(await applied({ ...base, status })).toMatchObject({
        status,
        plan_state: planState,
      });
    });

    test('one received again changes nothing, even stating otherwise', async () => {
      const base = await subscriber();
      const event = { ...base, id: next('twice') };
      const first = await applied(event);

      const again = await send({
        ...event,
        status: 'ended',
        occurred_at: ago(1),
      });

      expect(again.status).toBe(200);
      expect(again.body).toEqual({ outcome: 'replayed', subscription: first });
    });

    test('an event id is each subscription its own', async () => {
      const id = next('shared');
      await applied({ ...(await subscriber()), id });
      await applied({ ...(await subscriber()), id });
    });

    test('one that occurred before the last applied changes nothing', async () => {
      const base = await subscriber();
      const ended = await applied({
        ...base,
        status: 'ended',
        occurred_at: ago(10),
      });

      const late = { ...base, id: next('late'), occurred_at: ago(500) };
      const res = await send(late);
      expect(res.body).toEqual({ outcome: 'outdated', subscription: ended });
      expect((await send(late)).body.outcome).toBe('replayed');
    });

    test('of two at one instant the last applies, and an end stands', async () => {
      const base = { ...(await subscriber()), occurred_at: ago(30) };
      await applied(base);
      await applied({ ...base, status: 'ended' });

      const res = await send(base);
      expect(res.body.outcome).toBe('outdated');
      expect(res.body.subscription.status).toBe('ended');
    });

    test('a later one brings an ended subscription back', async () => {
      const base = await subscriber();
      await applied({ ...base, status: 'ended', occurred_at: ago(30) });
      expect((await applied({ ...base, occurred_at: ago(5) })).status).toBe(
        'active'
      );
    });

    test('sent together, the newest stands and one subscription is made', async () => {
      const base = await subscriber();
      const results = await Promise.all(
        [50, 10, 40, 20, 30].map((seconds) => {
          return send({
            ...base,
            status: seconds === 10 ? 'paused' : 'active',
            occurred_at: ago(seconds),
          });
        })
      );

      const ids = new Set(
        results.map((res) => {
          expect(res.status).toBe(200);
          return res.body.subscription.id;
        })
      );
      expect(ids.size).toBe(1);
      expect((await read([...ids][0])).status).toBe('paused');
    });

    test('changes the plan', async () => {
      const base = await subscriber();
      await applied({ ...base, occurred_at: ago(90) });
      const plan = await createPlan();
      expect((await applied({ ...base, plan_id: plan })).plan_id).toBe(plan);
    });
  });

  describe('a scheduled end', () => {
    const END = new Date(Date.now() + 10 * DAY * 1000).toISOString();

    test('is answered by the event, each read and the emitted event', async () => {
      const base = await subscriber();
      const before = await applied({ ...base, occurred_at: ago(90) });
      const emitted: NaturaliEngineEvent[] = [];
      const handler = (event: NaturaliEngineEvent) => {
        if (event.resourceId === before.id) emitted.push(event);
      };
      eventBus.on('naturali-engine:event', handler);
      let after;
      try {
        after = await applied({ ...base, ends_at: END });
      } finally {
        eventBus.off('naturali-engine:event', handler);
      }

      expect(after.ends_at).toBe(END);
      expect(await read(before.id)).toEqual(after);
      const list = await admin()
        .get('/api/v1/subscriptions')
        .query({ project_id: setup.projectId, actor_id: base.actor_id });
      expect(list.body.data).toEqual([after]);
      expect(emitted).toHaveLength(1);
      expect(JSON.parse(JSON.stringify(emitted[0]))).toMatchObject({
        type: 'subscriptions.updated',
        data: { id: before.id, ends_at: END },
      });
    });

    test('is carried by the event that creates the subscription', async () => {
      const base = await subscriber();
      expect((await applied({ ...base, ends_at: END })).ends_at).toBe(END);
    });

    test.each<[string, Body]>([
      ['leaving it out', {}],
      ['stating null', { ends_at: null }],
    ])('is cleared by an event %s', async (_name, body) => {
      const base = await subscriber();
      await applied({ ...base, occurred_at: ago(90), ends_at: END });
      expect((await applied({ ...base, ...body })).ends_at).toBeNull();
    });

    test('is moved by an event stating another', async () => {
      const base = await subscriber();
      await applied({ ...base, occurred_at: ago(90), ends_at: END });
      const moved = new Date(Date.parse(END) + DAY * 1000).toISOString();
      expect((await applied({ ...base, ends_at: moved })).ends_at).toBe(moved);
    });

    test.each<[string, Body, string | null]>([
      ['states it still', { ends_at: END }, END],
      ['leaves it out', {}, null],
    ])('is what the plan change says: %s', async (_name, body, ends_at) => {
      const base = await subscriber();
      await applied({ ...base, occurred_at: ago(90), ends_at: END });
      const plan_id = await createPlan();
      expect(await applied({ ...base, plan_id, ...body })).toMatchObject({
        plan_id,
        ends_at,
      });
    });

    test('is not changed by an event older than the last applied', async () => {
      const base = await subscriber();
      await applied({ ...base, occurred_at: ago(90) });
      await applied({ ...base, occurred_at: ago(10) });
      const late = await send({
        ...base,
        occurred_at: ago(50),
        ends_at: END,
      });
      expect(late.body).toMatchObject({
        outcome: 'outdated',
        subscription: { ends_at: null },
      });
    });

    test('is null once it ended, even when the event states one', async () => {
      const base = await subscriber();
      await applied({ ...base, occurred_at: ago(90), ends_at: END });
      expect(
        await applied({ ...base, status: 'ended', ends_at: ago(60) })
      ).toMatchObject({ status: 'ended', ends_at: null });
    });

    test.each([
      ['ahead', -10 * DAY],
      ['reached', DAY],
    ])('changes no status, limit or feature: %s', async (_name, seconds) => {
      const base = await subscriber({
        plan_id: await createPlan({
          active: {
            quotas: [cases(30)],
            policy_ids: [],
            features: ['case_export'],
          },
        }),
      });
      const subscription = await applied({ ...base, ends_at: ago(seconds) });

      expect(await read(subscription.id)).toMatchObject({
        status: 'active',
        plan_state: 'active',
      });
      const { quotas } = await allowance({ actor_id: base.actor_id });
      expect(quotas).toMatchObject([{ limit: 30 }]);
      const entitlements = await admin()
        .get('/api/v1/subscriptions/entitlements')
        .query({ project_id: setup.projectId, actor_id: base.actor_id });
      expect(entitlements.body).toMatchObject({
        features: ['case_export'],
        plan_state: 'active',
        valid_until: null,
      });
    });
  });

  describe('the grace period', () => {
    test('keeps a past due subscription under active, then lets it go', async () => {
      const base = await subscriber({
        plan_id: await createPlan({}, { grace_period_seconds: 7 * DAY }),
      });
      const since = ago(6 * DAY);
      const within = await applied({
        ...base,
        status: 'past_due',
        occurred_at: since,
      });
      expect(within).toMatchObject({
        plan_state: 'active',
        past_due_since: since,
      });

      // No event: only time goes by.
      await db.Subscription.update(
        { pastDueSince: new Date(ago(8 * DAY)) },
        { where: { publicId: within.id } }
      );
      expect((await read(within.id)).plan_state).toBe('past_due');
    });

    test('is not restarted by another past due event, and ends when paid', async () => {
      const base = await subscriber();
      const since = ago(500);
      const past = { ...base, status: 'past_due' };
      await applied({ ...past, occurred_at: since });

      const still = await applied({ ...past, occurred_at: ago(100) });
      expect(still.past_due_since).toBe(since);

      const paid = await applied({ ...base, occurred_at: ago(50) });
      expect(paid.past_due_since).toBeNull();
    });
  });

  describe('a refused event', () => {
    test.each<[string, Body, string]>([
      ['no event id', { id: undefined }, 'id'],
      ['no reference', { external_reference: '' }, 'external_reference'],
      ['no time', { occurred_at: undefined }, 'occurred_at'],
      ['a time with no offset', { occurred_at: '2026-01-01' }, 'occurred_at'],
      ['a time ahead', { occurred_at: ago(-3600) }, 'occurred_at'],
      ['no status', { status: undefined }, 'status'],
      ['an unknown status', { status: 'trialing' }, 'status'],
      ['no plan', { plan_id: undefined }, 'plan_id'],
      ['an unknown plan', { plan_id: 'plan_unknown' }, 'plan_id'],
      ['no subscriber', { actor_id: undefined }, 'actor_id'],
      ['two subscribers', { actor_group_id: 'agrp_x' }, 'actor_id'],
      [
        'an unknown group',
        { actor_id: undefined, actor_group_id: 'agrp_x' },
        'actor_group_id',
      ],
      [
        'a period ending before it begins',
        { current_period_start: ago(10), current_period_end: ago(20) },
        'current_period_end',
      ],
      ['an end with no offset', { ends_at: '2026-01-01' }, 'ends_at'],
    ])('%s', async (_name, body, field) => {
      await refused({ ...(await subscriber()), ...body }, field);
    });

    test('an unknown actor', async () => {
      const error = await refused({
        ...(await subscriber()),
        actor_id: 'actor_unknown',
      });
      expect(error.code).toBe('ACTOR_NOT_FOUND');
    });

    test('a reference of another subscriber', async () => {
      const base = await subscriber();
      await applied(base);
      await refused(
        { ...base, actor_id: await createActor() },
        'external_reference'
      );
    });
  });

  describe("the plan's units", () => {
    test("hold a group to its plan, and count no other group's", async () => {
      const plan = await createPlan({
        active: { quotas: [cases(2)], policy_ids: [] },
      });
      const actor = await createActor();
      const group = await createGroup([actor]);
      const other = await createGroup([actor]);
      const subscription = await applied({
        external_reference: next('ref'),
        actor_group_id: group,
        plan_id: plan,
      });

      const inGroup = { actor_id: actor, actor_group_id: group };
      expect((await reportCase(inGroup)).status).toBe(201);
      expect((await reportCase(inGroup)).status).toBe(201);
      const res = await reportCase(inGroup);
      expect(res.status).toBe(429);
      expect(res.body.error).toMatchObject({
        code: 'QUOTA_EXCEEDED',
        meta: { subscription_id: subscription.id, plan_id: plan, limit: 2 },
      });
      expect(res.body.error.meta).not.toHaveProperty('quota_id');
      expect(
        (await reportCase({ actor_id: actor, actor_group_id: other })).status
      ).toBe(201);

      expect(await allowance({ actor_group_id: group })).toMatchObject({
        allowed: false,
        quotas: [
          {
            quota_id: null,
            subscription_id: subscription.id,
            scope: 'actor_group',
            scope_ref: group,
            limit: 2,
            used: 2,
          },
        ],
      });
    });

    test("hold an actor outside its groups, and count nothing of a group's", async () => {
      const actor = await createActor();
      const group = await createGroup([actor]);
      await applied({
        ...(await subscriber()),
        actor_id: actor,
        plan_id: await createPlan({
          active: { quotas: [cases(1)], policy_ids: [] },
        }),
      });

      expect(
        (await reportCase({ actor_id: actor, actor_group_id: group })).status
      ).toBe(201);
      expect((await reportCase({ actor_id: actor })).status).toBe(201);
      expect((await reportCase({ actor_id: actor })).status).toBe(429);
    });

    test('follow each event and each change of the plan', async () => {
      const plan = await createPlan({
        active: { quotas: [cases(30)], policy_ids: [] },
        ended: { quotas: [cases(3)], policy_ids: [] },
      });
      const base = await subscriber({ plan_id: plan });
      const limits = async () => {
        const { quotas } = await allowance({ actor_id: base.actor_id });
        return quotas.map((quota: { limit: number }) => {
          return quota.limit;
        });
      };
      await applied({ ...base, occurred_at: ago(90) });
      expect(await limits()).toEqual([30]);

      const res = await admin()
        .patch(`/api/v1/plans/${plan}`)
        .send({ states: { active: { quotas: [cases(50)], policy_ids: [] } } });
      expect(res.status).toBe(200);
      expect(await limits()).toEqual([50]);

      await applied({ ...base, status: 'past_due', occurred_at: ago(60) });
      expect(await limits()).toEqual([]);
      await applied({ ...base, status: 'ended', occurred_at: ago(30) });
      expect(await limits()).toEqual([3]);
    });

    test('are those of the subscription not ended', async () => {
      const actor = await createActor();
      const planOf = (limit: number) => {
        const state = { quotas: [cases(limit)], policy_ids: [] };
        return createPlan({ active: state, ended: state });
      };
      await applied({
        ...(await subscriber()),
        actor_id: actor,
        plan_id: await planOf(10),
      });
      await applied({
        ...(await subscriber()),
        actor_id: actor,
        plan_id: await planOf(20),
        status: 'ended',
      });
      const { quotas } = await allowance({ actor_id: actor });
      expect(quotas).toMatchObject([{ limit: 10 }]);
    });

    test('announce a breach once per window', async () => {
      const base = await subscriber({
        plan_id: await createPlan({
          active: { quotas: [cases(1, { mode: 'monitor' })], policy_ids: [] },
        }),
      });
      const subscription = await applied(base);
      const announced: NaturaliEngineEvent[] = [];
      const handler = (event: NaturaliEngineEvent) => {
        if (event.type === 'subscriptions.quota_exceeded') {
          announced.push(event);
        }
      };
      eventBus.on('naturali-engine:event', handler);
      try {
        for (let i = 0; i < 4; i += 1) {
          expect((await reportCase({ actor_id: base.actor_id })).status).toBe(
            201
          );
        }
      } finally {
        eventBus.off('naturali-engine:event', handler);
      }
      expect(announced).toHaveLength(1);
      expect(announced[0]).toMatchObject({
        resourceType: 'subscription',
        data: {
          id: subscription.id,
          external_reference: base.external_reference,
          quota: { metric: 'units', unit: 'case', limit: 1, mode: 'monitor' },
          observed_value: 2,
        },
      });
      const fired = await db.AuditEntry.findAll({
        where: {
          action: 'subscriptions:MonitorBreach',
          resourcePublicId: subscription.id,
          outcome: 'success',
        },
      });
      expect(fired).toHaveLength(1);
    });
  });

  test('an actor joined into another brings its subscription', async () => {
    const base = await subscriber({
      plan_id: await createPlan({
        active: { quotas: [cases(7)], policy_ids: [] },
      }),
    });
    const { id } = await applied({ ...base, occurred_at: ago(90) });
    const into = await createActor();
    await joinActors({ from: base.actor_id, into, shape: 'accounts' });

    expect((await read(id)).actor_id).toBe(into);
    for (const actor_id of [into, base.actor_id]) {
      const { quotas } = await allowance({ actor_id });
      expect(quotas).toMatchObject([{ subscription_id: id, limit: 7 }]);
    }
    // The gateway still names the actor it knew.
    expect((await applied(base)).actor_id).toBe(into);
  });

  describe('deleting', () => {
    test('a plan with subscriptions is refused, ended ones included', async () => {
      const base = await subscriber();
      await applied({ ...base, status: 'ended' });

      const res = await admin().delete(`/api/v1/plans/${base.plan_id}`);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'PLAN_IN_USE',
        meta: { subscription_count: 1 },
      });
    });

    test('a subscriber deletes its subscription', async () => {
      const group = await createGroup();
      const plan = await createPlan();
      const { id } = await applied({
        external_reference: next('ref'),
        actor_group_id: group,
        plan_id: plan,
        status: 'ended',
      });
      expect(
        (await admin().delete(`/api/v1/actor-groups/${group}`)).status
      ).toBe(204);

      expect((await admin().get(`/api/v1/subscriptions/${id}`)).status).toBe(
        404
      );
      expect((await admin().delete(`/api/v1/plans/${plan}`)).status).toBe(204);
    });
  });

  describe('access', () => {
    test('needs a credential and its action', async () => {
      const { id } = await applied(await subscriber());
      const path = `/api/v1/subscriptions/${id}`;
      expect((await testClient.get(path)).status).toBe(401);
      expect((await testClient.post(EVENTS).send({})).status).toBe(401);

      const member = authenticatedTestClient(setup.userToken);
      expect((await member.get(path)).status).toBe(200);
      const none = authenticatedTestClient(setup.noPermToken as string);
      expect((await none.get(path)).status).toBe(404);
      const event = await none.post(EVENTS).send({
        ...(await subscriber()),
        project_id: setup.projectId,
        id: next('event'),
        occurred_at: ago(1),
        status: 'active',
      });
      expect(event.status).toBe(403);
    });

    test('an actor reads its own and its groups, and writes none', () => {
      return withActorTokens(async () => {
        const actor = await createActor();
        const group = await createGroup([actor]);
        const plan_id = await createPlan();
        const own = await applied({
          external_reference: next('ref'),
          actor_id: actor,
          plan_id,
        });
        const grouped = await applied({
          external_reference: next('ref'),
          actor_group_id: group,
          plan_id,
        });
        const other = await applied(await subscriber());
        const client = await actorClient({ actor });

        const list = await client.get('/api/v1/subscriptions');
        expect(list.status).toBe(200);
        expect(list.body.data).toMatchObject([
          { id: own.id },
          { id: grouped.id },
        ]);
        const statusOf = async (id: string) => {
          return (await client.get(`/api/v1/subscriptions/${id}`)).status;
        };
        expect(await statusOf(own.id)).toBe(200);
        expect(await statusOf(grouped.id)).toBe(200);
        expect(await statusOf(other.id)).toBe(404);

        const event = await client.post(EVENTS).send({
          ...(await subscriber({ actor_id: actor })),
          project_id: setup.projectId,
          id: next('event'),
          occurred_at: ago(1),
          status: 'active',
        });
        expect(event.status).toBe(403);
      });
    });

    test('the list filters by group', async () => {
      const group = await createGroup();
      const { id } = await applied({
        external_reference: next('ref'),
        actor_group_id: group,
        plan_id: await createPlan(),
      });
      const res = await admin()
        .get('/api/v1/subscriptions')
        .query({ project_id: setup.projectId, actor_group_id: group });
      expect(res.body.data).toMatchObject([{ id }]);
      expect(res.body.data).toHaveLength(1);
    });
  });
});

describe("The plan's cap", () => {
  let turn: AgentToolTurn;
  let sessionsOnly: string;
  let documentId: string;
  let agent: string;
  let toolName: string;

  const created = async (path: string, body: Body): Promise<string> => {
    const res = await turn.api().post(`/api/v1/${path}`).send(body);
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const createActor = () => {
    return created('actors', { project_id: turn.projectId, name: 'person' });
  };

  /** Puts a subscriber under a plan that, ended, allows no document read. */
  const subscribe = async (args: Body & { reference?: string }) => {
    const { reference, ...subscriber } = args;
    const plan = await created('plans', {
      project_id: turn.projectId,
      name: 'capped',
      states: {
        active: NOTHING,
        past_due: NOTHING,
        ended: { quotas: [], policy_ids: [sessionsOnly] },
      },
    });
    const external_reference = reference ?? turn.unique('ref');
    let at = 100;
    const move = async (status: string): Promise<string> => {
      at -= 1;
      const res = await turn
        .api()
        .post(EVENTS)
        .send({
          project_id: turn.projectId,
          external_reference,
          id: turn.unique('event'),
          occurred_at: ago(at),
          plan_id: plan,
          status,
          ...subscriber,
        });
      expect(res.body.outcome).toBe('applied');
      return res.body.subscription.id;
    };
    return { id: await move('active'), move };
  };

  /** A turn, started by the app's own key, whose tool reads the document. */
  const readInTurn = async (args: { actor: string; group?: string }) => {
    const session = await created('sessions', {
      agent_id: agent,
      actor_id: args.actor,
      ...(args.group ? { actor_group_id: args.group } : {}),
    });
    const content = proposeCalls([
      { name: toolName, args: { document_id: documentId } },
    ]).content;
    await created(`sessions/${session}/messages`, { message: content });
    const res = await turn
      .api()
      .post(`/api/v1/sessions/${session}/generate?wait=true`);
    expect(res.status).toBe(200);
    return JSON.stringify(res.body);
  };

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'plancap' });
    // Listing shows the document, so the plan's refused read of it is stated.
    sessionsOnly = await turn.createPolicy({
      statement: [
        {
          effect: 'Allow',
          action: ['agents:*', 'tools:CallTool', 'documents:ListDocuments'],
        },
      ],
    });
    documentId = await created('documents', {
      project_id: turn.projectId,
      content: 'only while it is paid',
    });
    const tool = await turn.createTool({
      type: 'builtin',
      execute: undefined,
      parameters: undefined,
      actions: ['get-document'],
    });
    toolName = `${tool.name}_get-document`;
    agent = await turn.createAgent({ tool_bindings: [{ tool_id: tool.id }] });
  });

  afterAll(async () => {
    await turn.close();
  });

  test("holds an actor's token from the event on", () => {
    return withActorTokens(async () => {
      const actor = await createActor();
      const policy = await turn.createPolicy({
        statement: [
          {
            effect: 'Allow',
            action: ['documents:GetDocument', 'documents:ListDocuments'],
          },
        ],
      });
      const { id, move } = await subscribe({ actor_id: actor });
      const minted = await turn
        .api()
        .post('/api/v1/actor-tokens')
        .send({
          actor_id: actor,
          audience: ACTOR_TOKEN_TEST_AUDIENCE,
          policy_ids: [policy],
        });
      const client = authenticatedTestClient(minted.body.access_token);
      const path = `/api/v1/documents/${documentId}`;
      expect((await client.get(path)).status).toBe(200);

      await move('ended');

      const res = await client.get(path);
      expect(res.status).toBe(403);
      expect(res.body.error.meta.denied_by).toEqual({
        type: 'subscription',
        id,
      });
      // The app's own key serves no actor.
      expect((await turn.api().get(path)).status).toBe(200);

      await move('active');
      expect((await client.get(path)).status).toBe(200);
    });
  });

  test("holds the tools of an actor's turn started by the app", async () => {
    const actor = await createActor();
    const { id, move } = await subscribe({ actor_id: actor });
    expect(await readInTurn({ actor })).toContain('only while it is paid');

    await move('ended');

    const refused = await readInTurn({ actor });
    expect(refused).not.toContain('only while it is paid');
    expect(refused).toContain(id);
  });

  test("holds a turn in a group to the group's, never to its actor's", async () => {
    const actor = await createActor();
    const group = await created('actor-groups', {
      project_id: turn.projectId,
      name: turn.unique('group'),
    });
    await turn
      .api()
      .put(`/api/v1/actor-groups/${group}/members/${actor}`)
      .send({ role: 'member' });
    const own = await subscribe({ actor_id: actor });
    const grouped = await subscribe({ actor_group_id: group });

    await own.move('ended');
    expect(await readInTurn({ actor, group })).toContain(
      'only while it is paid'
    );
    await own.move('active');
    await grouped.move('ended');
    expect(await readInTurn({ actor, group })).toContain(grouped.id);
  });
});
