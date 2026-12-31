import { db } from 'src/db';
import { eventBus, type NaturaliEngineEvent } from 'src/lib/eventBus';

import { joinActors } from '../../fixtures/actorUnions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * A `units` quota of `window: current` caps what a subscriber holds now, such
 * as 5 portfolios: a report adds, `release` gives back, and `holdings` states
 * the whole set from the app's own records.
 */

const UNITS = '/api/v1/quotas/units';
const RELEASE = `${UNITS}/release`;
const HOLDINGS = `${UNITS}/holdings`;

type Body = Record<string, unknown>;

describe('units held now', () => {
  let setup: Awaited<ReturnType<typeof setupProjectWithUsers>>;
  let sequence = 0;

  const next = (prefix: string) => {
    sequence += 1;
    return `${prefix}-${sequence}`;
  };

  const api = () => {
    return authenticatedTestClient(setup.adminToken);
  };

  const created = async (path: string, body: Body): Promise<string> => {
    const res = await api().post(`/api/v1/${path}`).send(body);
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const freshProject = () => {
    return created('projects', { name: next('unitholdings') });
  };

  const createActor = (project: string) => {
    return created('actors', { project_id: project, name: 'p' });
  };

  const createGroup = async (project: string, members: string[] = []) => {
    const group = await created('actor-groups', {
      project_id: project,
      name: 'family',
    });
    for (const actor of members) {
      const res = await api()
        .put(`/api/v1/actor-groups/${group}/members/${actor}`)
        .send({ role: 'member' });
      expect(res.status).toBe(200);
    }
    return group;
  };

  const createQuota = (project: string, body: Body = {}) => {
    return created('quotas', {
      project_id: project,
      scope: 'actor',
      metric: 'units',
      unit: 'portfolio',
      window: 'current',
      limit: 2,
      ...body,
    });
  };

  const report = (project: string, body: Body = {}) => {
    return api()
      .post(UNITS)
      .send({
        project_id: project,
        unit: 'portfolio',
        idempotency_key: next('key'),
        ...body,
      });
  };

  const reported = async (project: string, body: Body = {}) => {
    const res = await report(project, body);
    expect(res.status).toBe(201);
    return res.body;
  };

  const release = (project: string, key: string) => {
    return api()
      .post(RELEASE)
      .send({ project_id: project, idempotency_key: key });
  };

  const released = async (project: string, key: string) => {
    const res = await release(project, key);
    expect(res.status).toBe(200);
    return res.body;
  };

  const hold = (project: string, keys: string[], body: Body = {}) => {
    return api()
      .put(HOLDINGS)
      .send({
        project_id: project,
        unit: 'portfolio',
        idempotency_keys: keys,
        ...body,
      });
  };

  const held = async (project: string, keys: string[], body: Body = {}) => {
    const res = await hold(project, keys, body);
    expect(res.status).toBe(200);
    return res.body;
  };

  const budgets = async (project: string, query: Body = {}) => {
    const res = await api()
      .get(UNITS)
      .query({ project_id: project, unit: 'portfolio', ...query });
    expect(res.status).toBe(200);
    return res.body.quotas;
  };

  const rowsOf = async (key: string) => {
    return db.QuotaUnitReport.findAll({
      where: { idempotencyKey: key },
      order: [['id', 'ASC']],
    });
  };

  /** An actor subscribed to a plan whose `active` state holds these quotas. */
  const subscribed = async (project: string, quotas: Body[]) => {
    const nothing = { quotas: [], policy_ids: [] };
    const plan = await created('plans', {
      project_id: project,
      name: 'Pro',
      states: {
        active: { quotas, policy_ids: [] },
        past_due: nothing,
        ended: nothing,
      },
    });
    const actor = await createActor(project);
    const res = await api()
      .post('/api/v1/subscriptions/events')
      .send({
        project_id: project,
        id: next('event'),
        occurred_at: new Date(Date.now() - 60_000).toISOString(),
        status: 'active',
        external_reference: next('ref'),
        actor_id: actor,
        plan_id: plan,
      });
    expect(res.status).toBe(200);
    return { actor, plan, subscription: res.body.subscription.id };
  };

  beforeAll(async () => {
    setup = await setupProjectWithUsers({
      prefix: 'unitholdings',
      policyActions: ['quotas:ReportQuotaUnits', 'quotas:GetQuotaUnits'],
    });
  });

  describe('POST /api/v1/quotas/units', () => {
    test('counts what is held, whenever it was reported', async () => {
      const project = await freshProject();
      const actor_id = await createActor(project);
      const quota = await createQuota(project, { scope_ref: actor_id });
      await reported(project, { actor_id, idempotency_key: 'old' });
      await db.QuotaUnitReport.update(
        { createdAt: new Date('2020-01-01') },
        { where: { actorPublicId: actor_id } }
      );
      await reported(project, { actor_id });

      const res = await report(project, { actor_id });
      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toBeUndefined();
      expect(res.body.error.code).toBe('QUOTA_EXCEEDED');
      expect(res.body.error.meta).toEqual({
        quota_id: quota,
        metric: 'units',
        unit: 'portfolio',
        window: 'current',
        limit: 2,
        used: 2,
      });

      const read = await api().get(`/api/v1/quotas/${quota}`);
      expect(read.body.current_usage).toEqual({
        window_key: 'current',
        count: 2,
        resets_at: null,
      });
      expect(await budgets(project, { actor_id })).toEqual([
        expect.objectContaining({
          window: 'current',
          used: 2,
          remaining: 0,
          excess: 0,
          resets_at: null,
        }),
      ]);
    });

    test('a lowered limit keeps what is held and refuses new reports', async () => {
      const project = await freshProject();
      const actor_id = await createActor(project);
      const quota = await createQuota(project, { limit: 3 });
      const keys = ['a', 'b', 'c'];
      for (const idempotency_key of keys) {
        await reported(project, { actor_id, idempotency_key });
      }
      const lowered = await api()
        .patch(`/api/v1/quotas/${quota}`)
        .send({ limit: 1 });
      expect(lowered.status).toBe(200);

      expect(await budgets(project, { actor_id })).toMatchObject([
        { limit: 1, used: 3, remaining: 0, excess: 2 },
      ]);
      for (const key of ['a', 'b']) {
        expect((await report(project, { actor_id })).status).toBe(429);
        await released(project, key);
      }
      expect((await report(project, { actor_id })).status).toBe(429);
      await released(project, 'c');
      await reported(project, { actor_id });
    });

    test('a monitor quota lets the excess through, and shows it', async () => {
      const project = await freshProject();
      await createQuota(project, { scope: 'project', mode: 'monitor' });
      for (const idempotency_key of ['a', 'b', 'c']) {
        await reported(project, { idempotency_key });
      }
      expect(await budgets(project)).toMatchObject([{ used: 3, excess: 1 }]);
      await released(project, 'a');
      expect(await budgets(project)).toMatchObject([{ used: 2, excess: 0 }]);
    });

    test('announces a breach once, and again after what is held fits', async () => {
      const project = await freshProject();
      const quota = await createQuota(project, {
        scope: 'project',
        limit: 1,
        mode: 'monitor',
      });
      const breaches = () => {
        return db.AuditEntry.count({
          where: {
            action: 'quotas:MonitorBreach',
            resourcePublicId: quota,
            outcome: 'success',
          },
        });
      };
      for (const idempotency_key of ['a', 'b', 'c']) {
        await reported(project, { idempotency_key });
      }
      await released(project, 'a');
      await reported(project, { idempotency_key: 'd' });
      expect(await breaches()).toBe(1);

      await released(project, 'b');
      await released(project, 'c');
      await reported(project, { idempotency_key: 'e' });
      expect(await breaches()).toBe(2);
    });

    test('admits no more than the limit at once', async () => {
      const project = await freshProject();
      const actor_id = await createActor(project);
      await createQuota(project);
      const statuses = await Promise.all(
        Array.from({ length: 8 }, async () => {
          return (await report(project, { actor_id })).status;
        })
      );
      expect(statuses.sort()).toEqual([
        ...Array(2).fill(201),
        ...Array(6).fill(429),
      ]);
    });

    test('reports and releases at once never pass the limit', async () => {
      const project = await freshProject();
      const actor_id = await createActor(project);
      await createQuota(project, { limit: 3 });
      for (const idempotency_key of ['a', 'b', 'c']) {
        await reported(project, { actor_id, idempotency_key });
      }
      const [statuses] = await Promise.all([
        Promise.all(
          Array.from({ length: 8 }, async () => {
            return (await report(project, { actor_id })).status;
          })
        ),
        released(project, 'a'),
        // Several retries of one release free one place.
        released(project, 'b'),
        released(project, 'b'),
        released(project, 'b'),
      ]);
      const admitted = statuses.filter((status) => {
        return status === 201;
      }).length;
      expect(admitted).toBeLessThanOrEqual(2);
      expect(await budgets(project, { actor_id })).toMatchObject([
        { used: 1 + admitted, excess: 0 },
      ]);
    });
  });

  describe('POST /api/v1/quotas/units/release', () => {
    test('gives the units back and keeps their record', async () => {
      const project = await freshProject();
      const actor_id = await createActor(project);
      await createQuota(project);
      const key = next('portfolio');
      await reported(project, { actor_id, idempotency_key: key, quantity: 2 });
      expect((await report(project, { actor_id })).status).toBe(429);

      expect(await released(project, key)).toEqual({
        project_id: project,
        idempotency_key: key,
        key: null,
        released: true,
        unit: 'portfolio',
        quantity: 2,
        actor_id,
        actor_group_id: null,
        released_at: expect.any(String),
      });
      expect(await budgets(project, { actor_id })).toMatchObject([{ used: 0 }]);
      expect(await rowsOf(key)).toEqual([
        expect.objectContaining({ releasedAt: expect.any(Date) }),
      ]);
    });

    test('says an unknown or a released key held nothing', async () => {
      const project = await freshProject();
      const quota = await createQuota(project, { scope: 'project' });
      await reported(project, { idempotency_key: 'a' });
      await reported(project, { idempotency_key: 'b' });
      await released(project, 'a');

      for (const key of ['a', 'never']) {
        expect(await released(project, key)).toEqual({
          project_id: project,
          idempotency_key: key,
          key: null,
          released: false,
          unit: null,
          quantity: 0,
          actor_id: null,
          actor_group_id: null,
          released_at: null,
        });
      }
      const read = await api().get(`/api/v1/quotas/${quota}`);
      expect(read.body.current_usage.count).toBe(1);
    });

    test('takes the key from the Idempotency-Key header', async () => {
      const project = await freshProject();
      await reported(project, { idempotency_key: 'a' });
      const res = await api()
        .post(RELEASE)
        .set('Idempotency-Key', 'a')
        .send({ project_id: project });
      expect(res.body).toMatchObject({ released: true });
    });

    test('a released key counts again', async () => {
      const project = await freshProject();
      const key = next('portfolio');
      await createQuota(project, { scope: 'project', limit: 1 });
      await reported(project, { idempotency_key: key });
      await released(project, key);

      await reported(project, { idempotency_key: key });
      expect(await budgets(project)).toMatchObject([{ used: 1 }]);
      const replay = await report(project, { idempotency_key: key });
      expect(replay.status).toBe(200);
      expect(await released(project, key)).toMatchObject({ released: true });
      expect(await rowsOf(key)).toHaveLength(2);
    });

    test('is refused on a unit a time window counts', async () => {
      const project = await freshProject();
      await createQuota(project);
      const actor_id = await createActor(project);
      await reported(project, { actor_id, idempotency_key: 'a' });
      const monthly = await createQuota(project, {
        scope: 'project',
        window: 'calendar_month',
        mode: 'monitor',
      });

      const res = await release(project, 'a');
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'QUOTA_UNIT_WINDOWED',
        meta: {
          quota_id: monthly,
          unit: 'portfolio',
          window: 'calendar_month',
        },
      });
      expect(await budgets(project, { actor_id })).toEqual([
        expect.objectContaining({ window: 'current', used: 1 }),
        expect.objectContaining({ window: 'calendar_month', used: 1 }),
      ]);

      expect((await api().delete(`/api/v1/quotas/${monthly}`)).status).toBe(
        204
      );
      expect(await released(project, 'a')).toMatchObject({ released: true });
    });

    test('a window created later still counts a released event', async () => {
      const project = await freshProject();
      await reported(project, { idempotency_key: 'a' });
      await released(project, 'a');
      await createQuota(project, {
        scope: 'project',
        window: 'calendar_month',
      });
      expect(await budgets(project)).toMatchObject([{ used: 1 }]);
    });

    test('another subscriber’s window does not refuse it', async () => {
      const project = await freshProject();
      const [ana, bia] = [
        await createActor(project),
        await createActor(project),
      ];
      await createQuota(project, { scope_ref: bia, window: 'calendar_month' });
      await reported(project, { actor_id: ana, idempotency_key: 'a' });
      await reported(project, { actor_id: bia, idempotency_key: 'b' });
      expect((await release(project, 'b')).status).toBe(409);
      expect(await released(project, 'a')).toMatchObject({ released: true });
    });

    test('releases the units of a deleted actor', async () => {
      const project = await freshProject();
      const actor_id = await createActor(project);
      await createQuota(project, { scope: 'project' });
      await reported(project, { actor_id, idempotency_key: 'a' });
      expect((await api().delete(`/api/v1/actors/${actor_id}`)).status).toBe(
        200
      );
      expect(await budgets(project)).toMatchObject([{ used: 1 }]);
      expect(await released(project, 'a')).toMatchObject({ released: true });
      expect(await budgets(project)).toMatchObject([{ used: 0 }]);
    });

    test('refuses no key, and a caller without the action', async () => {
      const project = await freshProject();
      const missing = await api().post(RELEASE).send({ project_id: project });
      expect(missing.status).toBe(400);
      expect(missing.body.error.code).toBe('VALIDATION_FAILED');

      const body = { project_id: setup.projectId, idempotency_key: 'a' };
      expect((await testClient.post(RELEASE).send(body)).status).toBe(401);
      const refused = await authenticatedTestClient(setup.userToken)
        .post(RELEASE)
        .send(body);
      expect(refused.status).toBe(403);
    });
  });

  describe('PUT /api/v1/quotas/units/holdings', () => {
    test('adopts what exists above the limit, once', async () => {
      const project = await freshProject();
      const actor_id = await createActor(project);
      const quota = await createQuota(project);

      const keys = ['a', 'b', 'c', 'd'];
      const quotas = [
        {
          quota_id: quota,
          subscription_id: null,
          scope: 'actor',
          scope_ref: null,
          per_key: false,
          window: 'current',
          mode: 'enforce',
          limit: 2,
          used: 4,
          remaining: 0,
          excess: 2,
          resets_at: null,
        },
      ];
      const answer = {
        project_id: project,
        unit: 'portfolio',
        actor_id,
        actor_group_id: null,
        key: null,
        released: 0,
        used: 4,
        quotas,
      };
      expect(await held(project, [...keys, 'a'], { actor_id })).toEqual({
        ...answer,
        added: 4,
      });
      expect(await held(project, keys, { actor_id })).toEqual({
        ...answer,
        added: 0,
      });
      expect((await report(project, { actor_id })).status).toBe(429);
      // What was adopted is what the app reports and releases by key.
      const replay = await report(project, { actor_id, idempotency_key: 'a' });
      expect(replay.status).toBe(200);
      expect(await released(project, 'a')).toMatchObject({ released: true });
    });

    test('recounts after a lost release', async () => {
      const project = await freshProject();
      const [actor_id, other] = [
        await createActor(project),
        await createActor(project),
      ];
      await createQuota(project);
      await reported(project, { actor_id, idempotency_key: 'a' });
      await reported(project, { actor_id, idempotency_key: 'lost' });
      await reported(project, { actor_id: other, idempotency_key: 'other' });
      await reported(project, {
        actor_id,
        idempotency_key: 'document',
        unit: 'document',
      });

      expect(await held(project, ['a', 'b'], { actor_id })).toMatchObject({
        added: 1,
        released: 1,
        used: 2,
        quotas: [{ excess: 0 }],
      });
      expect(await held(project, [], { actor_id })).toMatchObject({
        added: 0,
        released: 2,
        used: 0,
      });
      // Neither another subscriber's units nor another unit's.
      expect(await released(project, 'other')).toMatchObject({
        released: true,
      });
      expect(await released(project, 'document')).toMatchObject({
        released: true,
      });
    });

    test('a group’s are its own, whichever member they name', async () => {
      const project = await freshProject();
      const ana = await createActor(project);
      const family = await createGroup(project, [ana]);
      await createQuota(project, { scope: 'actor_group' });
      await reported(project, {
        actor_id: ana,
        actor_group_id: family,
        idempotency_key: 'shared',
      });
      await reported(project, { actor_id: ana, idempotency_key: 'personal' });

      expect(
        await held(project, ['shared', 'more'], { actor_group_id: family })
      ).toMatchObject({ added: 1, released: 0, used: 2 });
      expect(await held(project, [], { actor_id: ana })).toMatchObject({
        released: 1,
        used: 0,
      });
      expect(await held(project, [], { actor_group_id: family })).toMatchObject(
        { released: 2, used: 0 }
      );
    });

    test('refuses a key held elsewhere and changes nothing', async () => {
      const project = await freshProject();
      const [ana, bia] = [
        await createActor(project),
        await createActor(project),
      ];
      await createQuota(project);
      await reported(project, { actor_id: ana, idempotency_key: 'a' });
      await reported(project, { actor_id: bia, idempotency_key: 'b' });

      const res = await hold(project, ['c', 'b'], { actor_id: ana });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'IDEMPOTENCY_KEY_REUSED',
        meta: { idempotency_key: 'b' },
      });
      expect(await released(project, 'c')).toMatchObject({ released: false });
      expect(await released(project, 'a')).toMatchObject({ released: true });
    });

    test('is refused on a unit a time window counts', async () => {
      const project = await freshProject();
      await createQuota(project, { scope: 'project', window: 'rolling_24h' });
      const res = await hold(project, ['a']);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('QUOTA_UNIT_WINDOWED');
      expect(await budgets(project)).toMatchObject([{ used: 0 }]);
    });

    test('a group does not release what a member’s window counts', async () => {
      const project = await freshProject();
      const ana = await createActor(project);
      const family = await createGroup(project, [ana]);
      await createQuota(project, { window: 'calendar_month' });
      await reported(project, {
        actor_id: ana,
        actor_group_id: family,
        idempotency_key: 'a',
      });
      const actor_group_id = family;
      expect((await hold(project, [], { actor_group_id })).status).toBe(409);
      expect(await held(project, ['a', 'b'], { actor_group_id })).toMatchObject(
        { added: 1, released: 0, used: 2 }
      );
    });

    test('holdings and reports at once leave one unit per key', async () => {
      const project = await freshProject();
      const actor_id = await createActor(project);
      await createQuota(project, { limit: 3 });
      const keys = ['a', 'b', 'c'];
      const statuses = await Promise.all([
        ...keys.map(async (idempotency_key) => {
          return (await report(project, { actor_id, idempotency_key })).status;
        }),
        ...[1, 2, 3].map(async () => {
          return (await hold(project, keys, { actor_id })).status;
        }),
      ]);
      expect(
        statuses.every((status) => {
          return status === 200 || status === 201;
        })
      ).toBe(true);
      expect(await budgets(project, { actor_id })).toMatchObject([{ used: 3 }]);
    });

    test('an actor joined into another brings what it held', async () => {
      const project = await freshProject();
      const [from, into] = [
        await createActor(project),
        await createActor(project),
      ];
      await createQuota(project);
      await reported(project, { actor_id: from, idempotency_key: 'a' });
      await reported(project, { actor_id: into, idempotency_key: 'b' });
      await joinActors({ from, into, shape: 'accounts' });

      expect((await report(project, { actor_id: into })).status).toBe(429);
      expect(await held(project, ['a', 'b'], { actor_id: into })).toMatchObject(
        { added: 0, released: 0, used: 2 }
      );
      expect(await held(project, ['b'], { actor_id: into })).toMatchObject({
        released: 1,
        used: 1,
      });
    });

    test.each([
      ['no keys', { idempotency_keys: undefined }],
      ['an empty key', { idempotency_keys: [''] }],
      ['a key too long', { idempotency_keys: ['k'.repeat(256)] }],
      ['a key that is no string', { idempotency_keys: [1] }],
      [
        'too many keys',
        {
          idempotency_keys: Array.from({ length: 10_001 }, (_, index) => {
            return `k${index}`;
          }),
        },
      ],
      ['a unit that is no name', { unit: 'Port folio' }],
      ['another project’s group', { actor_group_id: 'agrp_missing' }],
      [
        'an actor and a group',
        { actor_id: 'actor_missing', actor_group_id: 'agrp_missing' },
      ],
    ])('refuses %s', async (_name, body) => {
      const res = await hold(await freshProject(), ['a'], body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('takes the most keys it says', async () => {
      const project = await freshProject();
      const keys = Array.from({ length: 10_000 }, (_, index) => {
        return `portfolio-${index}`;
      });
      expect(await held(project, keys)).toMatchObject({ added: 10_000 });
      expect(await held(project, keys.slice(1))).toMatchObject({
        added: 0,
        released: 1,
        used: 9_999,
      });
    });

    test('refuses a caller without the action', async () => {
      const body = {
        project_id: setup.projectId,
        unit: 'portfolio',
        idempotency_keys: [],
      };
      expect((await testClient.put(HOLDINGS).send(body)).status).toBe(401);
      const refused = await authenticatedTestClient(setup.userToken)
        .put(HOLDINGS)
        .send(body);
      expect(refused.status).toBe(403);
    });
  });

  describe('a plan', () => {
    const portfolios = (body: Body = {}) => {
      return {
        metric: 'units',
        unit: 'portfolio',
        window: 'current',
        limit: 1,
        ...body,
      };
    };

    test('caps what its subscriber holds', async () => {
      const project = await freshProject();
      const { actor, plan, subscription } = await subscribed(project, [
        portfolios(),
      ]);
      const actor_id = actor;
      await reported(project, { actor_id, idempotency_key: 'a' });

      const res = await report(project, { actor_id });
      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toBeUndefined();
      expect(res.body.error.meta).toEqual({
        subscription_id: subscription,
        plan_id: plan,
        metric: 'units',
        unit: 'portfolio',
        window: 'current',
        limit: 1,
        used: 1,
      });

      await released(project, 'a');
      expect(await held(project, ['b', 'c'], { actor_id })).toMatchObject({
        added: 2,
        quotas: [
          {
            quota_id: null,
            subscription_id: subscription,
            used: 2,
            excess: 1,
            resets_at: null,
          },
        ],
      });
    });

    test('with a time window on the unit refuses a release', async () => {
      const project = await freshProject();
      const { actor, plan, subscription } = await subscribed(project, [
        portfolios({ limit: 5 }),
        portfolios({ limit: 9, window: 'calendar_month' }),
      ]);
      await reported(project, { actor_id: actor, idempotency_key: 'a' });
      const res = await release(project, 'a');
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'QUOTA_UNIT_WINDOWED',
        meta: { subscription_id: subscription, plan_id: plan },
      });
      // Its plan counts only what it holds outside groups.
      const family = await createGroup(project, [actor]);
      await reported(project, {
        actor_id: actor,
        actor_group_id: family,
        idempotency_key: 'shared',
      });
      expect(await released(project, 'shared')).toMatchObject({
        released: true,
      });
    });

    test('announces a breach again after what is held fits', async () => {
      const project = await freshProject();
      const { actor, subscription } = await subscribed(project, [
        portfolios({ mode: 'monitor' }),
      ]);
      const announced: NaturaliEngineEvent[] = [];
      const handler = (event: NaturaliEngineEvent) => {
        if (
          event.type === 'subscriptions.quota_exceeded' &&
          event.resourceId === subscription
        ) {
          announced.push(event);
        }
      };
      eventBus.on('naturali-engine:event', handler);
      try {
        for (const idempotency_key of ['a', 'b', 'c']) {
          await reported(project, { actor_id: actor, idempotency_key });
        }
        await held(project, ['a'], { actor_id: actor });
        await reported(project, { actor_id: actor });
      } finally {
        eventBus.off('naturali-engine:event', handler);
      }
      expect(
        announced.map(({ data }) => {
          return data;
        })
      ).toMatchObject([
        { window_key: 'current', observed_value: 2 },
        { window_key: 'current', observed_value: 2 },
      ]);
    });
  });
});
