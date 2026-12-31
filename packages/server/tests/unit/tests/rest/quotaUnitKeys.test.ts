import { db } from 'src/db';
import { eventBus, type NaturaliEngineEvent } from 'src/lib/eventBus';

import { joinActors } from '../../fixtures/actorUnions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/**
 * A `units` quota with `per_key: true` holds each `key` its reports name to
 * the limit apart, such as the wallets of each portfolio.
 */

const UNITS = '/api/v1/quotas/units';
const RELEASE = `${UNITS}/release`;
const HOLDINGS = `${UNITS}/holdings`;

type Body = Record<string, unknown>;

const PER_KEY = {
  metric: 'units',
  unit: 'wallet',
  window: 'current',
  per_key: true,
  limit: 2,
};

const TOTAL = { ...PER_KEY, per_key: false, limit: 3 };

describe('units of each key', () => {
  let setup: Awaited<ReturnType<typeof setupProjectWithUsers>>;
  let project: string;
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

  const createActor = () => {
    return created('actors', { project_id: project, name: 'p' });
  };

  const createGroup = async (member: string) => {
    const group = await created('actor-groups', {
      project_id: project,
      name: 'family',
    });
    const res = await api()
      .put(`/api/v1/actor-groups/${group}/members/${member}`)
      .send({ role: 'member' });
    expect(res.status).toBe(200);
    return group;
  };

  const createQuota = (body: Body = {}) => {
    return created('quotas', {
      project_id: project,
      scope: 'actor',
      ...PER_KEY,
      ...body,
    });
  };

  const report = (body: Body = {}) => {
    return api()
      .post(UNITS)
      .send({
        project_id: project,
        unit: 'wallet',
        idempotency_key: next('wallet'),
        ...body,
      });
  };

  const reported = async (body: Body = {}) => {
    const res = await report(body);
    expect(res.status).toBe(201);
    return res.body;
  };

  const release = (body: Body) => {
    return api()
      .post(RELEASE)
      .send({ project_id: project, ...body });
  };

  const releasedKey = async (key: string) => {
    const res = await release({ unit: 'wallet', key });
    expect(res.status).toBe(200);
    return res.body;
  };

  const hold = (body: Body) => {
    return api()
      .put(HOLDINGS)
      .send({ project_id: project, unit: 'wallet', ...body });
  };

  const held = async (body: Body) => {
    const res = await hold(body);
    expect(res.status).toBe(200);
    return res.body;
  };

  const allowance = async (query: Body = {}) => {
    const res = await api()
      .get(UNITS)
      .query({ project_id: project, unit: 'wallet', ...query });
    expect(res.status).toBe(200);
    return res.body;
  };

  const used = async (query: Body = {}) => {
    const { quotas } = await allowance(query);
    return quotas.map((quota: { used: number | null }) => {
      return quota.used;
    });
  };

  /** The keys and idempotency keys of what is held in the project. */
  const heldRows = async () => {
    const { id } = (await db.Project.findOne({
      where: { publicId: project },
    })) as { id: number };
    const rows = await db.QuotaUnitReport.findAll({
      where: { projectId: id, releasedAt: null },
      order: [['idempotencyKey', 'ASC']],
    });
    return rows.map(({ key, idempotencyKey }) => {
      return [key, idempotencyKey];
    });
  };

  const breachesOf = (quota: string) => {
    return db.AuditEntry.count({
      where: {
        action: 'quotas:MonitorBreach',
        resourcePublicId: quota,
        outcome: 'success',
      },
    });
  };

  const eventsOf = async (args: {
    type: string;
    resourceId: string;
    during: () => Promise<void>;
  }) => {
    const events: Body[] = [];
    const handler = (event: NaturaliEngineEvent) => {
      if (event.type === args.type && event.resourceId === args.resourceId) {
        events.push(event.data as Body);
      }
    };
    eventBus.on('naturali-engine:event', handler);
    try {
      await args.during();
    } finally {
      eventBus.off('naturali-engine:event', handler);
    }
    return events;
  };

  const subscribe = async (quotas: Body[]) => {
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
    const actor_id = await createActor();
    const res = await api()
      .post('/api/v1/subscriptions/events')
      .send({
        project_id: project,
        id: next('event'),
        occurred_at: new Date(Date.now() - 60_000).toISOString(),
        status: 'active',
        external_reference: next('ref'),
        actor_id,
        plan_id: plan,
      });
    expect(res.status).toBe(200);
    return { actor_id, plan, subscription: res.body.subscription.id };
  };

  const firedOf = async (subscription: string) => {
    const row = await db.Subscription.findOne({
      where: { publicId: subscription },
    });
    return row?.firedQuotaWindows;
  };

  beforeAll(async () => {
    setup = await setupProjectWithUsers({
      prefix: 'unitkeys',
      policyActions: ['quotas:ReportQuotaUnits'],
    });
  });

  beforeEach(async () => {
    project = await created('projects', { name: next('unitkeys') });
  });

  describe('the quota', () => {
    test('is another one than the total of the same unit and window', async () => {
      const perKey = await createQuota();
      const total = await createQuota({ per_key: undefined });
      for (const per_key of [true, false]) {
        const same = await api()
          .post('/api/v1/quotas')
          .send({ project_id: project, scope: 'actor', ...PER_KEY, per_key });
        expect(same.status).toBe(409);
        expect(same.body.error.code).toBe('QUOTA_CONFLICT');
      }
      const read = async (id: string) => {
        return (await api().get(`/api/v1/quotas/${id}`)).body.per_key;
      };
      expect(await read(perKey)).toBe(true);
      expect(await read(total)).toBe(false);
    });

    test('has no one usage to report', async () => {
      const quota = await createQuota({ scope: 'project' });
      await reported({ key: 'port_1' });
      const res = await api().get(`/api/v1/quotas/${quota}`);
      expect(res.body.current_usage).toBeNull();
    });

    test('is refused on another metric, or as no boolean', async () => {
      const quota = { project_id: project, scope: 'project', limit: 5 };
      const tokens = { metric: 'tokens', window: 'calendar_month' };
      const send = (body: Body) => {
        return api()
          .post('/api/v1/quotas')
          .send({ ...quota, ...body });
      };
      for (const body of [
        { ...tokens, per_key: true },
        { ...PER_KEY, per_key: 'true' },
      ]) {
        const res = await send(body);
        expect(res.status).toBe(400);
        expect(res.body.error.message).toContain('per_key');
      }
      expect((await send({ ...tokens, per_key: false })).status).toBe(201);
    });

    test('a formation declares it and may not change it', async () => {
      const template = (per_key: boolean) => {
        return {
          resources: {
            Wallets: {
              type: 'quota',
              properties: { scope: 'actor', ...PER_KEY, per_key },
            },
          },
        };
      };
      const res = await api()
        .post('/api/v1/formations')
        .send({ project_id: project, name: 'plan', template: template(true) });
      expect(res.body.status).toBe('active');
      const put = async (per_key: boolean) => {
        const changed = await api()
          .put(`/api/v1/formations/${res.body.id}`)
          .send({ template: template(per_key) });
        return changed.body.status;
      };
      expect(await put(true)).toBe('active');
      expect(await put(false)).toBe('failed');
      const list = await api()
        .get('/api/v1/quotas')
        .query({ project_id: project });
      expect(list.body.data).toMatchObject([{ per_key: true }]);
    });
  });

  describe('a report', () => {
    test('is held to the limit of its key', async () => {
      const quota = await createQuota();
      const actor_id = await createActor();
      expect(await reported({ actor_id, key: 'port_1' })).toMatchObject({
        key: 'port_1',
      });
      await reported({ actor_id, key: 'port_1' });
      const res = await report({ actor_id, key: 'port_1' });
      expect(res.status).toBe(429);
      expect(res.body.error.meta).toEqual({
        quota_id: quota,
        metric: 'units',
        unit: 'wallet',
        key: 'port_1',
        window: 'current',
        limit: 2,
        used: 2,
      });
      await reported({ actor_id, key: 'port_2' });
      expect(await used({ actor_id, key: 'port_1' })).toEqual([2]);
      expect(await used({ actor_id, key: 'port_2' })).toEqual([1]);
      expect(await used({ actor_id, key: 'never' })).toEqual([0]);
    });

    test('is held to the limit of its key in a time window', async () => {
      await createQuota({ window: 'calendar_month', limit: 1 });
      const actor_id = await createActor();
      await reported({ actor_id, key: 'port_1' });
      const res = await report({ actor_id, key: 'port_1' });
      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toBeDefined();
      expect(res.body.error.meta).toMatchObject({ key: 'port_1', used: 1 });
      await reported({ actor_id, key: 'port_2' });
    });

    test('at once never passes a total through two keys, nor a key', async () => {
      await createQuota();
      await createQuota(TOTAL);
      const actor_id = await createActor();
      const statuses = await Promise.all(
        ['port_1', 'port_2'].flatMap((key) => {
          return Array.from({ length: 5 }, async () => {
            return (await report({ actor_id, key })).status;
          });
        })
      );
      expect(statuses.sort()).toEqual([
        ...Array(3).fill(201),
        ...Array(7).fill(429),
      ]);
      const [ofOne, total] = await used({ actor_id, key: 'port_1' });
      const [ofOther] = await used({ actor_id, key: 'port_2' });
      expect(total).toBe(3);
      expect([ofOne, ofOther].sort()).toEqual([1, 2]);
    });

    test('without its key is refused where a per_key quota counts it', async () => {
      const actor_id = await createActor();
      const early = next('early');
      await reported({ actor_id, idempotency_key: early });
      await createQuota({ mode: 'monitor' });

      const res = await report({ actor_id });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'VALIDATION_FAILED',
        meta: { field: 'key' },
      });
      // Counted before the quota was: its replay counts nothing again.
      const replay = await report({ actor_id, idempotency_key: early });
      expect(replay.status).toBe(200);
      // No actor quota counts what is reported for no one.
      expect(await reported()).toMatchObject({ key: null });
      expect(await used({ actor_id, key: 'port_1' })).toEqual([0]);
    });

    test.each([[''], [1], ['k'.repeat(256)], ['a\0b']])(
      'refuses the key %j',
      async (key) => {
        const res = await report({ key });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
    );

    test('stores a key as it is', async () => {
      await createQuota({ scope: 'project', limit: 1 });
      const keys = ['a', 'A', ' a', 'a%', 'é"]', 'k'.repeat(255)];
      for (const key of keys) {
        expect(await reported({ key })).toMatchObject({ key });
      }
      expect(await used({ key: 'a%' })).toEqual([1]);
    });

    test('sent again of another key is refused', async () => {
      const idempotency_key = next('wallet');
      await reported({ key: 'port_1', idempotency_key });
      const same = await report({ key: 'port_1', idempotency_key });
      expect(same.status).toBe(200);
      for (const key of ['port_2', undefined]) {
        const res = await report({ key, idempotency_key });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      }
    });
  });

  test('a read without the key answers no count of a per_key quota', async () => {
    await createQuota({ mode: 'monitor' });
    await createQuota(TOTAL);
    const actor_id = await createActor();
    await reported({ actor_id, key: 'port_1' });

    expect(await allowance({ actor_id })).toMatchObject({
      key: null,
      allowed: false,
      quotas: [
        { per_key: true, used: null, remaining: null, excess: null },
        { per_key: false, used: 1, remaining: 2, excess: 0 },
      ],
    });
    expect(await allowance({ actor_id, key: 'port_1' })).toMatchObject({
      key: 'port_1',
      allowed: true,
      quotas: [{ used: 1, remaining: 1, excess: 0 }, { used: 1 }],
    });
  });

  describe('a release of a key', () => {
    test('gives back every unit of it, whoever holds it', async () => {
      await createQuota({ scope: 'project', limit: 9 });
      const [ana, bia] = [await createActor(), await createActor()];
      const family = await createGroup(ana);
      const key = 'port_1';
      await reported({ actor_id: ana, key, quantity: 2 });
      await reported({ actor_id: bia, key });
      await reported({ actor_id: ana, actor_group_id: family, key });
      await reported({ actor_group_id: family, key });
      await reported({ key: 'port_2', idempotency_key: 'other key' });
      await reported({ key, unit: 'document', idempotency_key: 'other unit' });

      expect(await releasedKey(key)).toEqual({
        project_id: project,
        idempotency_key: null,
        key,
        released: true,
        unit: 'wallet',
        quantity: 5,
        actor_id: null,
        actor_group_id: null,
        released_at: expect.any(String),
      });
      expect(await heldRows()).toEqual([
        ['port_2', 'other key'],
        [key, 'other unit'],
      ]);
      expect(await releasedKey(key)).toMatchObject({
        key,
        released: false,
        unit: null,
        quantity: 0,
        released_at: null,
      });
    });

    test('is refused whole when a window counts one of its units', async () => {
      const [ana, bia] = [await createActor(), await createActor()];
      const monthly = await createQuota({
        scope_ref: bia,
        window: 'calendar_month',
      });
      await reported({ actor_id: ana, key: 'port_1' });
      await reported({ actor_id: bia, key: 'port_1' });
      const res = await release({ unit: 'wallet', key: 'port_1' });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'QUOTA_UNIT_WINDOWED',
        meta: { quota_id: monthly },
      });
      expect(await heldRows()).toHaveLength(2);
    });

    test('at once with reports of new holders leaves none of them counted twice', async () => {
      await createQuota({ scope: 'project', limit: 100 });
      const actors = await Promise.all(Array.from({ length: 6 }, createActor));
      await reported({ key: 'port_1' });
      const answers = await Promise.all([
        ...actors.map((actor_id) => {
          return report({ actor_id, key: 'port_1' });
        }),
        release({ unit: 'wallet', key: 'port_1' }),
        release({ unit: 'wallet', key: 'port_1' }),
      ]);
      const quantity = answers.slice(-2).reduce((sum, { status, body }) => {
        expect(status).toBe(200);
        return sum + body.quantity;
      }, 0);
      expect(await used({ key: 'port_1' })).toEqual([7 - quantity]);
    });

    test('of one report answers the key it was of', async () => {
      const { idempotency_key } = await reported({ key: 'port_1' });
      expect((await release({ idempotency_key })).body).toMatchObject({
        idempotency_key,
        key: 'port_1',
        released: true,
      });
    });

    test.each([
      [
        'a report and a key',
        { idempotency_key: 'a', unit: 'wallet', key: 'k' },
      ],
      ['a report and a unit', { idempotency_key: 'a', unit: 'wallet' }],
      ['a key of no unit', { key: 'port_1' }],
      ['a unit of no key', { unit: 'wallet' }],
      ['a unit that is no name', { unit: 'Wal let', key: 'port_1' }],
      ['nothing', {}],
    ])('refuses %s', async (_name, body) => {
      const res = await release(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('holdings', () => {
    test('of a key leave every other key as it is', async () => {
      await createQuota();
      await createQuota(TOTAL);
      const actor_id = await createActor();
      await reported({ actor_id, key: 'port_1', idempotency_key: 'a' });
      await reported({ actor_id, key: 'port_1', idempotency_key: 'lost' });
      await reported({ actor_id, key: 'port_2', idempotency_key: 'z' });

      expect(
        await held({
          actor_id,
          key: 'port_1',
          idempotency_keys: ['a', 'b', 'c'],
        })
      ).toMatchObject({
        key: 'port_1',
        added: 2,
        released: 1,
        used: 3,
        quotas: [
          { per_key: true, used: 3, excess: 1 },
          { per_key: false, used: 4, excess: 1 },
        ],
      });
      expect(await heldRows()).toEqual([
        ['port_1', 'a'],
        ['port_1', 'b'],
        ['port_1', 'c'],
        ['port_2', 'z'],
      ]);
      // A unit of another key stays there, and nothing changes.
      const moved = await hold({
        actor_id,
        key: 'port_1',
        idempotency_keys: ['z'],
      });
      expect(moved.status).toBe(409);
      expect(moved.body.error).toMatchObject({
        code: 'IDEMPOTENCY_KEY_REUSED',
        meta: { idempotency_key: 'z' },
      });
      expect(await heldRows()).toHaveLength(4);
    });

    test('of every key adopt an app at once', async () => {
      await createQuota({ limit: 5 });
      const actor_id = await createActor();
      const keys = Array.from({ length: 40 }, (_, portfolio) => {
        return {
          key: `port_${portfolio}`,
          idempotency_keys: Array.from(
            { length: portfolio < 20 ? 7 : 8 },
            (_wallet, wallet) => {
              return `wallet_${portfolio}_${wallet}`;
            }
          ),
        };
      });
      const answer = {
        actor_id,
        key: null,
        released: 0,
        used: 300,
        quotas: [{ per_key: true, used: null, excess: null }],
      };
      expect(await held({ actor_id, keys })).toMatchObject({
        ...answer,
        added: 300,
      });
      expect(await held({ actor_id, keys })).toMatchObject({
        ...answer,
        added: 0,
      });
      expect(await allowance({ actor_id, key: 'port_39' })).toMatchObject({
        allowed: false,
        quotas: [{ used: 8, excess: 3 }],
      });
      expect(await held({ actor_id, keys: keys.slice(1) })).toMatchObject({
        released: 7,
        used: 293,
      });
    });

    test('of every key move a unit, and release what no key states', async () => {
      const actor_id = await createActor();
      const other = await createActor();
      await reported({ actor_id, idempotency_key: 'of no key' });
      await reported({ actor_id, idempotency_key: 'early' });
      await reported({ actor_id, key: 'port_1', idempotency_key: 'moved' });
      await reported({ actor_id, key: 'port_1', idempotency_key: 'kept' });
      await reported({ actor_id: other, key: 'port_1', idempotency_key: 'x' });
      await createQuota();

      expect(
        await held({
          actor_id,
          keys: [
            { key: 'port_1', idempotency_keys: ['kept', 'early'] },
            { key: 'port_2', idempotency_keys: ['moved'] },
            { key: 'port_3', idempotency_keys: [] },
          ],
        })
      ).toMatchObject({ added: 2, released: 3, used: 3 });
      expect(await heldRows()).toEqual([
        ['port_1', 'early'],
        ['port_1', 'kept'],
        ['port_2', 'moved'],
        ['port_1', 'x'],
      ]);
      const taken = await hold({
        actor_id,
        keys: [{ key: 'port_1', idempotency_keys: ['x'] }],
      });
      expect(taken.status).toBe(409);
      expect(await heldRows()).toHaveLength(4);
    });

    test('of no key touch no keyed unit', async () => {
      const actor_id = await createActor();
      await reported({ actor_id, key: 'port_1', idempotency_key: 'a' });
      await reported({ actor_id, idempotency_key: 'b' });
      expect(await held({ actor_id, idempotency_keys: ['c'] })).toMatchObject({
        key: null,
        added: 1,
        released: 1,
        used: 1,
      });
      expect(await heldRows()).toEqual([
        ['port_1', 'a'],
        [null, 'c'],
      ]);

      await createQuota();
      const res = await hold({ actor_id, idempotency_keys: [] });
      expect(res.status).toBe(400);
      expect(res.body.error.meta).toEqual({ field: 'key' });
      expect(await heldRows()).toHaveLength(2);
    });

    test('of an actor joined into another count under it', async () => {
      await createQuota();
      const [from, into] = [await createActor(), await createActor()];
      await reported({ actor_id: from, key: 'port_1', idempotency_key: 'a' });
      await joinActors({ from, into, shape: 'accounts' });
      expect(
        await held({
          actor_id: into,
          key: 'port_1',
          idempotency_keys: ['a', 'b'],
        })
      ).toMatchObject({ added: 1, released: 0, quotas: [{ used: 2 }] });
      expect(await releasedKey('port_1')).toMatchObject({ quantity: 2 });
    });

    const ofKey = (key: unknown, idempotency_keys: unknown = ['a']) => {
      return { key, idempotency_keys };
    };

    test.each([
      ['neither form', {}],
      ['both forms', { keys: [ofKey('k')], idempotency_keys: ['a'] }],
      ['keys and a key', { keys: [ofKey('k')], key: 'k' }],
      ['keys that are no list', { keys: ofKey('k') }],
      ['a key that is no object', { keys: ['k'] }],
      ['an entry of no key', { keys: [ofKey(undefined)] }],
      ['an entry of no units', { keys: [ofKey('k', null)] }],
      ['one key twice', { keys: [ofKey('k'), ofKey('k', ['b'])] }],
      ['a unit of two keys', { keys: [ofKey('k'), ofKey('l')] }],
      [
        'too many units over its keys',
        {
          keys: ['k', 'l'].map((key) => {
            return ofKey(
              key,
              Array.from({ length: 5_001 }, (_, index) => {
                return `${key}${index}`;
              })
            );
          }),
        },
      ],
    ])('refuse %s', async (_name, body) => {
      const res = await hold(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('quotas.exceeded', () => {
    test('fires once per key, and again once the key fits', async () => {
      const quota = await createQuota({
        scope: 'project',
        limit: 1,
        mode: 'monitor',
      });
      const events = await eventsOf({
        type: 'quotas.exceeded',
        resourceId: quota,
        during: async () => {
          for (const key of ['port_1', 'port_1', 'port_1', 'port_2']) {
            await reported({ key });
          }
          await reported({ key: 'port_2' });
          expect(await breachesOf(quota)).toBe(2);

          // One key back within its limit re-arms that key alone.
          await releasedKey('port_1');
          await reported({ key: 'port_1' });
          await reported({ key: 'port_1' });
          await reported({ key: 'port_2' });
        },
      });
      expect(
        events.map(({ key, observed_value, window_key, per_key }) => {
          return { key, observed_value, window_key, per_key };
        })
      ).toEqual(
        ['port_1', 'port_2', 'port_1'].map((key) => {
          return {
            key,
            observed_value: 2,
            window_key: 'current',
            per_key: true,
          };
        })
      );
      const audited = await db.AuditEntry.findOne({
        where: {
          action: 'quotas:MonitorBreach',
          resourcePublicId: quota,
          outcome: 'success',
        },
      });
      expect(audited?.detail).toMatchObject({ key: expect.any(String) });
    });

    test('of an enforce quota fires once however often it refuses', async () => {
      const quota = await createQuota({ scope: 'project', limit: 1 });
      const events = await eventsOf({
        type: 'quotas.exceeded',
        resourceId: quota,
        during: async () => {
          for (const key of ['port_1', 'port_2']) {
            await reported({ key });
            const refused = await Promise.all([
              report({ key }),
              report({ key }),
              report({ key }),
            ]);
            expect(
              refused.map(({ status }) => {
                return status;
              })
            ).toEqual([429, 429, 429]);
          }
          const changed = await api()
            .patch(`/api/v1/quotas/${quota}`)
            .send({ limit: 2 });
          expect(changed.status).toBe(200);
          await reported({ key: 'port_1' });
          expect((await report({ key: 'port_1' })).status).toBe(429);
        },
      });
      expect(
        events.map(({ key }) => {
          return key;
        })
      ).toEqual(['port_1', 'port_2', 'port_1']);
    });

    test('holdings of every key re-arm only the keys that fit', async () => {
      const quota = await createQuota({
        scope: 'project',
        limit: 1,
        mode: 'monitor',
      });
      for (const key of ['port_1', 'port_2']) {
        for (const wallet of ['a', 'b', 'c']) {
          await reported({ key, idempotency_key: `${key}${wallet}` });
        }
      }
      await held({
        keys: [
          { key: 'port_1', idempotency_keys: ['port_1a'] },
          { key: 'port_2', idempotency_keys: ['port_2a', 'port_2b'] },
        ],
      });
      await reported({ key: 'port_1' });
      await reported({ key: 'port_2' });
      expect(await breachesOf(quota)).toBe(3);
    });
  });

  describe('a plan', () => {
    test('caps each key beside the total of its subscriber', async () => {
      const { actor_id, plan, subscription } = await subscribe([
        PER_KEY,
        TOTAL,
      ]);
      const read = await api().get(`/api/v1/plans/${plan}`);
      expect(read.body.states.active.quotas).toMatchObject([
        { per_key: true, limit: 2 },
        { per_key: false, limit: 3 },
      ]);

      await reported({ actor_id, key: 'port_1' });
      await reported({ actor_id, key: 'port_1' });
      const ofKey = await report({ actor_id, key: 'port_1' });
      expect(ofKey.status).toBe(429);
      expect(ofKey.body.error.meta).toMatchObject({
        subscription_id: subscription,
        plan_id: plan,
        key: 'port_1',
        used: 2,
      });
      await reported({ actor_id, key: 'port_2' });
      const inTotal = await report({ actor_id, key: 'port_3' });
      expect(inTotal.status).toBe(429);
      expect(inTotal.body.error.meta).toMatchObject({ limit: 3, used: 3 });
      expect(inTotal.body.error.meta.key).toBeUndefined();
      expect((await report({ actor_id })).status).toBe(400);
    });

    test('refuses one per_key quota stated twice, or on another metric', async () => {
      const send = (quotas: Body[]) => {
        const nothing = { quotas: [], policy_ids: [] };
        return api()
          .post('/api/v1/plans')
          .send({
            project_id: project,
            name: 'Pro',
            states: {
              active: { quotas, policy_ids: [] },
              past_due: nothing,
              ended: nothing,
            },
          });
      };
      const tokens = { metric: 'tokens', window: 'calendar_month', limit: 1 };
      for (const quotas of [
        [PER_KEY, { ...PER_KEY, limit: 9 }],
        [{ ...tokens, per_key: true }],
      ]) {
        expect((await send(quotas)).status).toBe(400);
      }
    });

    test('announces each key once, and keeps what a total one fired', async () => {
      const { actor_id, subscription } = await subscribe([
        { ...PER_KEY, limit: 1, mode: 'monitor' },
        { ...TOTAL, limit: 1, mode: 'monitor' },
      ]);
      const events = await eventsOf({
        type: 'subscriptions.quota_exceeded',
        resourceId: subscription,
        during: async () => {
          for (const key of ['port_1', 'port_1', 'port_1', 'port_2']) {
            await reported({ actor_id, key });
          }
          await reported({ actor_id, key: 'port_2' });
          await releasedKey('port_1');
          await reported({ actor_id, key: 'port_1' });
          await reported({ actor_id, key: 'port_1' });
        },
      });
      expect(
        events.map(({ key, quota }) => {
          return [(quota as Body).per_key, key];
        })
      ).toEqual([
        [true, 'port_1'],
        [false, undefined],
        [true, 'port_2'],
        [true, 'port_1'],
      ]);
      expect(await firedOf(subscription)).toEqual({
        '["units","wallet","current",null]': 'current:1',
        '["units","wallet","current",null,"per_key","port_1"]': 'current:1',
        '["units","wallet","current",null,"per_key","port_2"]': 'current:1',
      });
    });

    test('forgets the past windows of its keys', async () => {
      const { actor_id, subscription } = await subscribe([
        { ...PER_KEY, window: 'calendar_month', limit: 1, mode: 'monitor' },
      ]);
      const total = '["units","wallet","calendar_month",null]';
      const ofKey = (key: string) => {
        return `["units","wallet","calendar_month",null,"per_key","${key}"]`;
      };
      await db.Subscription.update(
        {
          firedQuotaWindows: {
            [total]: '2020-01:1',
            [ofKey('port_0')]: '2020-01:1',
          },
        },
        { where: { publicId: subscription } }
      );
      await reported({ actor_id, key: 'port_1', quantity: 2 });
      expect(await firedOf(subscription)).toEqual({
        [total]: '2020-01:1',
        [ofKey('port_1')]: expect.stringMatching(/:1$/),
      });
    });
  });
});
