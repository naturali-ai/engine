import { db } from 'src/db';

import { joinActors } from '../../fixtures/actorUnions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/** A subscriber whose gateway goes on charging is not deleted unasked. */

type Body = Record<string, unknown>;

const DAY = 24 * 60 * 60 * 1000;
const NOTHING = { quotas: [], policy_ids: [] };

const from = (ms: number): string => {
  return new Date(Date.now() + ms).toISOString();
};

describe('Deleting a subscriber', () => {
  let adminToken: string;
  let projectId: string;
  let plan: string;
  let sequence = 0;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  const created = async (path: string, body: Body): Promise<Body> => {
    const res = await admin()
      .post(`/api/v1/${path}`)
      .send({ project_id: projectId, ...body });
    expect(res.status).toBe(201);
    return res.body;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'subdelete',
      policyActions: [],
      createNoPermUser: false,
    });
    ({ adminToken, projectId } = setup);
    const { id } = await created('plans', {
      name: 'Pro',
      states: { active: NOTHING, past_due: NOTHING, ended: NOTHING },
    });
    plan = String(id);
  });

  const subscribe = async (subscriber: Body, state: Body = {}) => {
    sequence += 1;
    const res = await admin()
      .post('/api/v1/subscriptions/events')
      .send({
        project_id: projectId,
        id: `event-${sequence}`,
        external_reference: `ref-${sequence}`,
        occurred_at: from(-60_000),
        status: 'active',
        plan_id: plan,
        ...subscriber,
        ...state,
      });
    expect(res.status).toBe(200);
    return res.body.subscription.id as string;
  };

  const status = async (path: string): Promise<number> => {
    return (await admin().get(path)).status;
  };

  const kinds = [
    { noun: 'actor', path: 'actors', field: 'actor_id', deleted: 200 },
    {
      noun: 'actor group',
      path: 'actor-groups',
      field: 'actor_group_id',
      deleted: 204,
    },
  ];

  describe.each(kinds)('an $noun', ({ path, field, deleted }) => {
    const subscriber = async (...states: Body[]) => {
      const { id } = await created(path, { name: 'subscriber' });
      const subscriptions: string[] = [];
      for (const state of states) {
        subscriptions.push(await subscribe({ [field]: id }, state));
      }
      return { url: `/api/v1/${path}/${String(id)}`, subscriptions };
    };

    test.each(['active', 'past_due', 'paused'])(
      'with one %s and no end set stays whole',
      async (state) => {
        const { url, subscriptions } = await subscriber(
          { status: 'ended' },
          { status: state }
        );
        for (const query of ['', '?active_subscriptions=refuse']) {
          const res = await admin().delete(`${url}${query}`);
          expect(res.status).toBe(409);
          expect(res.body.error).toMatchObject({
            code: 'SUBSCRIPTION_ACTIVE',
            meta: { subscription_ids: [subscriptions[1]] },
          });
        }
        expect(await status(url)).toBe(200);
        for (const id of subscriptions) {
          expect(await status(`/api/v1/subscriptions/${id}`)).toBe(200);
        }
      }
    );

    test('with only those ended or set to end is deleted', async () => {
      const { url, subscriptions } = await subscriber(
        { status: 'ended' },
        { ends_at: from(DAY) }
      );
      expect((await admin().delete(url)).status).toBe(deleted);
      for (const id of subscriptions) {
        expect(await status(`/api/v1/subscriptions/${id}`)).toBe(404);
      }
    });

    test('is deleted with them when asked', async () => {
      const { url, subscriptions } = await subscriber({});
      const bad = await admin().delete(`${url}?active_subscriptions=keep`);
      expect(bad.status).toBe(400);
      const res = await admin().delete(`${url}?active_subscriptions=delete`);
      expect(res.status).toBe(deleted);
      expect(await status(`/api/v1/subscriptions/${subscriptions[0]}`)).toBe(
        404
      );
    });
  });

  test('an actor counts those left on one joined into it', async () => {
    const { id: gone } = await created('actors', { name: 'joined' });
    const { id: stays } = await created('actors', { name: 'stays' });
    const subscription = await subscribe({ actor_id: gone });
    await joinActors({
      from: String(gone),
      into: String(stays),
      shape: 'accounts',
    });
    const row = await db.Actor.findOne({ where: { publicId: String(gone) } });
    await db.Subscription.update(
      { actorId: row!.id as number },
      { where: { publicId: subscription } }
    );
    const res = await admin().delete(`/api/v1/actors/${String(stays)}`);
    expect(res.body.error).toMatchObject({
      code: 'SUBSCRIPTION_ACTIVE',
      meta: { subscription_ids: [subscription] },
    });
  });

  test.each([
    ['actor', 'actor_id'],
    ['actor_group', 'actor_group_id'],
  ])('a formation removing an %s is refused', async (type, field) => {
    const { id, resources } = await created('formations', {
      name: `subscriber-${type}`,
      template: {
        resources: { Who: { type, properties: { name: 'declared' } } },
      },
    });
    const [declared] = resources as { physical_resource_id: string }[];
    await subscribe({ [field]: declared!.physical_resource_id });
    const res = await admin().delete(`/api/v1/formations/${String(id)}`);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).toContain('SUBSCRIPTION_ACTIVE');
    const { body } = await admin().get(`/api/v1/formations/${String(id)}`);
    expect(body.status).toBe('active');
  });
});
