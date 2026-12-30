import { db } from 'src/db';
import { eventBus, type NaturaliEngineEvent } from 'src/lib/eventBus';

import {
  ACTOR_TOKEN_TEST_AUDIENCE,
  withActorTokens,
} from '../../fixtures/actorTokenEnv';
import { joinActors } from '../../fixtures/actorUnions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { asWire } from '../../fixtures/eventCapture';
import { pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient, testClient } from '../../testClient';

/** The features a subscriber has now, and what tells an app they changed. */

type Body = Record<string, unknown>;

const PATH = '/api/v1/subscriptions/entitlements';
const DAY = 24 * 60 * 60;
const NOTHING = { quotas: [], policy_ids: [] };

const NONE = {
  features: [],
  plan_id: null,
  plan_state: null,
  subscription_id: null,
  valid_until: null,
};

const STATES = {
  active: { ...NOTHING, features: ['export', 'reports'] },
  past_due: { ...NOTHING, features: ['reports'] },
  ended: { ...NOTHING, features: ['history'] },
};

/** An instant `seconds` before now. */
const ago = (seconds: number): string => {
  return new Date(Date.now() - seconds * 1000).toISOString();
};

/** The bus events of `types` that `run` causes, in order. */
const announcedBy = async (
  types: string[],
  run: () => Promise<unknown>
): Promise<NaturaliEngineEvent[]> => {
  const announced: NaturaliEngineEvent[] = [];
  const handler = (event: NaturaliEngineEvent) => {
    if (types.includes(event.type)) announced.push(event);
  };
  eventBus.on('naturali-engine:event', handler);
  try {
    await run();
  } finally {
    eventBus.off('naturali-engine:event', handler);
  }
  return announced;
};

const SUBSCRIPTION_CHANGES = ['subscriptions.created', 'subscriptions.updated'];

describe('GET /subscriptions/entitlements', () => {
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

  const createGroup = async (...members: string[]) => {
    const group = await created('actor-groups', { name: 'clinic' });
    for (const actor of members) {
      const res = await admin()
        .put(`/api/v1/actor-groups/${group}/members/${actor}`)
        .send({ role: 'member' });
      expect(res.status).toBe(200);
    }
    return group;
  };

  const createPlan = (body: Body = {}) => {
    return created('plans', { name: 'Clinic', states: STATES, ...body });
  };

  const planListing = (...features: string[]) => {
    return createPlan({
      states: { ...STATES, active: { ...NOTHING, features } },
    });
  };

  const send = async (body: Body) => {
    const res = await admin()
      .post('/api/v1/subscriptions/events')
      .send({
        project_id: setup.projectId,
        id: next('event'),
        occurred_at: ago(60),
        status: 'active',
        ...body,
      });
    expect(res.status).toBe(200);
    return res.body;
  };

  /** Puts a new subscriber under a plan; answers what every event names. */
  const subscribe = async (body: Body = {}) => {
    const base = {
      external_reference: next('ref'),
      ...('actor_group_id' in body ? {} : { actor_id: await createActor() }),
      plan_id: await createPlan(),
      ...body,
    };
    const { subscription } = await send(base);
    return { base, id: subscription.id as string };
  };

  const ask = (query: Body) => {
    return admin()
      .get(PATH)
      .query({ project_id: setup.projectId, ...query });
  };

  const entitlements = async (query: Body) => {
    const res = await ask(query);
    expect(res.status).toBe(200);
    return res.body;
  };

  const actorClient = async (args: { actor: string; group?: string }) => {
    const policy = await created('policies', {
      document: {
        statement: [{ effect: 'Allow', action: ['subscriptions:*'] }],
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
      prefix: 'entitlements',
      policyActions: ['subscriptions:GetSubscriptionEntitlements'],
      createOtherProject: true,
    });
  });

  describe('the plan state', () => {
    test('no subscription has no feature', async () => {
      expect(await entitlements({ actor_id: await createActor() })).toEqual(
        NONE
      );
      expect(
        await entitlements({ actor_group_id: await createGroup() })
      ).toEqual(NONE);
    });

    test.each([
      ['active', 'active'],
      ['past_due', 'past_due'],
      ['paused', 'ended'],
      ['ended', 'ended'],
    ] as const)('%s answers the features of %s', async (status, state) => {
      const { base, id } = await subscribe({
        status,
        current_period_start: ago(DAY),
        current_period_end: ago(-DAY),
      });
      expect(await entitlements({ actor_id: base.actor_id })).toEqual({
        features: STATES[state].features,
        plan_id: base.plan_id,
        plan_state: state,
        subscription_id: id,
        // Nothing changes at the period's end until an event does.
        valid_until: null,
      });
    });

    test('reaching the end of the period changes nothing', async () => {
      const { base } = await subscribe({
        current_period_start: ago(2 * DAY),
        current_period_end: ago(DAY),
      });
      expect(await entitlements({ actor_id: base.actor_id })).toMatchObject({
        plan_state: 'active',
        valid_until: null,
      });
    });

    test('grace keeps active, until the instant the answer names', async () => {
      const { base, id } = await subscribe({
        plan_id: await createPlan({ grace_period_seconds: 7 * DAY }),
      });
      const since = ago(30);
      await send({ ...base, status: 'past_due', occurred_at: since });
      const until = new Date(Date.parse(since) + 7 * DAY * 1000);
      const query = { actor_id: base.actor_id };

      expect(await entitlements(query)).toMatchObject({
        features: STATES.active.features,
        plan_state: 'active',
        valid_until: until.toISOString(),
      });

      // No event: only time goes by.
      await db.Subscription.update(
        { pastDueSince: new Date(ago(7 * DAY)) },
        { where: { publicId: id } }
      );
      expect(await entitlements(query)).toMatchObject({
        features: STATES.past_due.features,
        plan_state: 'past_due',
        valid_until: null,
      });
    });
  });

  describe('which subscription', () => {
    test("an actor's own outside a group, the group's in it", async () => {
      const actor = await createActor();
      const group = await createGroup(actor);
      const own = await subscribe({
        actor_id: actor,
        plan_id: await planListing('own'),
      });
      const alone = await entitlements({ actor_id: actor });
      expect(alone).toMatchObject({
        features: ['own'],
        subscription_id: own.id,
      });
      const inGroup = { actor_id: actor, actor_group_id: group };
      expect(await entitlements(inGroup)).toEqual(NONE);

      const grouped = await subscribe({
        actor_group_id: group,
        plan_id: await planListing('grouped'),
      });
      for (const query of [inGroup, { actor_group_id: group }]) {
        expect(await entitlements(query)).toMatchObject({
          features: ['grouped'],
          subscription_id: grouped.id,
        });
      }
      expect(await entitlements({ actor_id: actor })).toEqual(alone);
    });

    test('an ended one only when it is the only one', async () => {
      const actor = await createActor();
      const paying = await subscribe({ actor_id: actor });
      const ended = await subscribe({ actor_id: actor, status: 'ended' });
      const governing = async () => {
        return (await entitlements({ actor_id: actor })).subscription_id;
      };
      expect(await governing()).toBe(paying.id);
      await send({ ...paying.base, status: 'ended', occurred_at: ago(5) });
      expect(await governing()).toBe(ended.id);
    });

    test('of an actor joined into another, by either id', async () => {
      const { base, id } = await subscribe();
      const from = String(base.actor_id);
      const into = await createActor();
      const announced = await announcedBy(SUBSCRIPTION_CHANGES, () => {
        return joinActors({ from, into, shape: 'accounts' });
      });
      expect(announced).toMatchObject([
        { type: 'subscriptions.updated', data: { id, actor_id: into } },
      ]);
      for (const actor_id of [from, into]) {
        expect((await entitlements({ actor_id })).subscription_id).toBe(id);
      }
    });
  });

  describe('a change', () => {
    test('of the subscription is announced, one that changed nothing is not', async () => {
      const base = {
        external_reference: next('ref'),
        actor_id: await createActor(),
        plan_id: await createPlan(),
      };
      const twice = { ...base, id: next('twice'), status: 'ended' };
      const announced = await announcedBy(SUBSCRIPTION_CHANGES, async () => {
        await send({ ...base, occurred_at: ago(90) });
        await send(twice);
        expect((await send(twice)).outcome).toBe('replayed');
        const late = await send({ ...base, occurred_at: ago(80) });
        expect(late.outcome).toBe('outdated');
      });

      expect(announced).toMatchObject([
        {
          type: 'subscriptions.created',
          data: { actor_id: base.actor_id, plan_state: 'active' },
        },
        {
          type: 'subscriptions.updated',
          data: { actor_id: base.actor_id, plan_state: 'ended' },
        },
      ]);
      const read = await admin().get(
        `/api/v1/subscriptions/${announced[1].resourceId}`
      );
      expect(asWire(announced[1].data)).toEqual(read.body);
    });

    test('of plan answers its features', async () => {
      const { base } = await subscribe();
      const plan = await planListing('upgraded');
      await send({ ...base, plan_id: plan, occurred_at: ago(5) });
      expect(await entitlements({ actor_id: base.actor_id })).toMatchObject({
        features: ['upgraded'],
        plan_id: plan,
      });
    });

    test('of the features of the plan is announced and answered', async () => {
      const { base } = await subscribe();
      const announced = await announcedBy(['plans.updated'], async () => {
        const res = await admin()
          .patch(`/api/v1/plans/${base.plan_id}`)
          .send({
            states: { active: { ...NOTHING, features: ['changed'] } },
          });
        expect(res.status).toBe(200);
      });
      expect(announced).toMatchObject([
        {
          resourceId: base.plan_id,
          data: { states: { active: { features: ['changed'] } } },
        },
      ]);
      expect(await entitlements({ actor_id: base.actor_id })).toMatchObject({
        features: ['changed'],
      });
    });

    test('reaches a webhook that declares it', async () => {
      const url = 'https://example.com/entitlements';
      const fetchMock = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => {
          return new Response('{}', { status: 200 });
        });
      const policy = await created('policies', {
        document: {
          statement: [
            {
              effect: 'Allow',
              action: ['subscriptions:GetSubscription', 'plans:GetPlan'],
            },
          ],
        },
      });
      await created('webhooks', {
        name: 'cache',
        url,
        events: ['subscriptions.*', 'plans.updated'],
        policy_ids: [policy],
      });
      const { base, id } = await subscribe();
      await admin()
        .patch(`/api/v1/plans/${base.plan_id}`)
        .send({ name: 'Hospital' });

      const received = (type: string, resource: unknown) => {
        return fetchMock.mock.calls.some(([calledUrl, init]) => {
          if (calledUrl !== url) return false;
          const event = JSON.parse((init as { body: string }).body);
          return event.event === type && event.resource_id === resource;
        });
      };
      try {
        await pollUntil({
          read: () => {
            return (
              received('subscriptions.created', id) &&
              received('plans.updated', base.plan_id)
            );
          },
          done: Boolean,
        });
      } finally {
        fetchMock.mockRestore();
      }
    });
  });

  describe('who reads it', () => {
    test('needs a credential and its action', async () => {
      const query = {
        project_id: setup.projectId,
        actor_id: await createActor(),
      };
      expect((await testClient.get(PATH).query(query)).status).toBe(401);
      const member = authenticatedTestClient(setup.userToken);
      expect((await member.get(PATH).query(query)).status).toBe(200);
      const none = authenticatedTestClient(setup.noPermToken as string);
      expect((await none.get(PATH).query(query)).status).toBe(403);
    });

    test('names a subscriber of the project', async () => {
      const stranger = await created('actors', {
        project_id: setup.otherProjectId,
        name: 'stranger',
      });
      const refusals: [Body, number, string][] = [
        [{}, 400, 'VALIDATION_FAILED'],
        [{ actor_id: stranger }, 400, 'ACTOR_NOT_FOUND'],
        [{ actor_group_id: 'agrp_x' }, 400, 'VALIDATION_FAILED'],
        [
          {
            actor_id: await createActor(),
            actor_group_id: await createGroup(),
          },
          403,
          'ACTOR_GROUP_MEMBERSHIP_REQUIRED',
        ],
      ];
      for (const [query, status, code] of refusals) {
        const res = await ask(query);
        expect(res.status).toBe(status);
        expect(res.body.error.code).toBe(code);
      }
    });

    test("an actor reads its own and its groups', and no other's", () => {
      return withActorTokens(async () => {
        const actor = await createActor();
        const group = await createGroup(actor);
        const own = await subscribe({ actor_id: actor });
        const grouped = await subscribe({ actor_group_id: group });
        const other = await subscribe();
        const client = await actorClient({ actor });
        const reads = async (query: Body) => {
          const res = await client.get(PATH).query(query);
          return res.body.subscription_id ?? res.body.error.code;
        };

        expect(await reads({})).toBe(own.id);
        expect(await reads({ actor_id: actor })).toBe(own.id);
        expect(await reads({ actor_group_id: group })).toBe(grouped.id);
        expect(await reads({ actor_id: other.base.actor_id })).toBe(
          'ACTOR_MISMATCH'
        );
        // A group it is not in answers as one that does not exist.
        for (const actor_group_id of [await createGroup(), 'agrp_missing']) {
          expect(await reads({ actor_group_id })).toBe(
            'ACTOR_GROUP_MEMBERSHIP_REQUIRED'
          );
        }
      });
    });

    test("a request acting in a group reads the group's", () => {
      return withActorTokens(async () => {
        const actor = await createActor();
        const group = await createGroup(actor);
        await subscribe({ actor_id: actor });
        const { id } = await subscribe({ actor_group_id: group });
        const client = await actorClient({ actor, group });

        const res = await client.get(PATH);
        expect(res.body.subscription_id).toBe(id);
        const mismatch = await client
          .get(PATH)
          .query({ actor_group_id: await createGroup(actor) });
        expect(mismatch.body.error.code).toBe('ACTOR_GROUP_MISMATCH');
      });
    });
  });
});
