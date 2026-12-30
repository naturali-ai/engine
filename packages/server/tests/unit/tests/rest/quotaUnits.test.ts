import { db } from 'src/db';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * A `units` quota counts what the app reports with `POST /quotas/units`, such
 * as one case of a clinic, and holds it to a limit per window.
 */

const UNITS = '/api/v1/quotas/units';

type Body = Record<string, unknown>;

describe('units quotas', () => {
  let adminToken: string;
  let userToken: string;
  let noPermToken: string;
  let readerProject: string;
  let sequence = 0;

  const api = () => {
    return authenticatedTestClient(adminToken);
  };

  const created = async (path: string, body: Body): Promise<string> => {
    const res = await api().post(`/api/v1/${path}`).send(body);
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const freshProject = () => {
    sequence += 1;
    return created('projects', { name: `quotaunits-${sequence}` });
  };

  const createActor = (project: string) => {
    return created('actors', { project_id: project, name: 'p' });
  };

  const createGroup = async (project: string, members: string[] = []) => {
    const group = await created('actor-groups', {
      project_id: project,
      name: 'clinic',
    });
    for (const actor of members) {
      const res = await api()
        .put(`/api/v1/actor-groups/${group}/members/${actor}`)
        .send({ role: 'member' });
      expect(res.status).toBe(200);
    }
    return group;
  };

  const quotaBody = (project: string, body: Body = {}) => {
    return {
      project_id: project,
      scope: 'project',
      metric: 'units',
      unit: 'case',
      window: 'calendar_month',
      limit: 2,
      ...body,
    };
  };

  const createQuota = (project: string, body: Body = {}) => {
    return created('quotas', quotaBody(project, body));
  };

  const report = (project: string, body: Body = {}) => {
    sequence += 1;
    return api()
      .post(UNITS)
      .send({
        project_id: project,
        unit: 'case',
        idempotency_key: `key-${sequence}`,
        ...body,
      });
  };

  const reported = async (project: string, body: Body = {}) => {
    const res = await report(project, body);
    expect(res.status).toBe(201);
    return res.body;
  };

  const allowance = async (project: string, query: Body = {}) => {
    const res = await api()
      .get(UNITS)
      .query({ project_id: project, unit: 'case', ...query });
    expect(res.status).toBe(200);
    return res.body;
  };

  const currentUsage = async (quota: string) => {
    const res = await api().get(`/api/v1/quotas/${quota}`);
    expect(res.status).toBe(200);
    return res.body.current_usage;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'quotaunits',
      policyActions: ['quotas:GetQuotaUnits'],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    noPermToken = setup.noPermToken as string;
    readerProject = setup.projectId;
  });

  describe('POST /api/v1/quotas/units', () => {
    test('counts the units and answers the report', async () => {
      const project = await freshProject();
      const quota = await createQuota(project, { limit: 10 });

      expect(
        await reported(project, { quantity: 3, idempotency_key: 'case-1' })
      ).toEqual({
        project_id: project,
        unit: 'case',
        quantity: 3,
        actor_id: null,
        actor_group_id: null,
        key: null,
        idempotency_key: 'case-1',
        created_at: expect.any(String),
      });
      await reported(project);

      expect(await currentUsage(quota)).toMatchObject({ count: 4 });
    });

    test('refuses a report past the limit and counts nothing of it', async () => {
      const project = await freshProject();
      const quota = await createQuota(project, { limit: 3 });
      await reported(project, { quantity: 2 });

      const res = await report(project, { quantity: 2 });
      expect(res.status).toBe(429);
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      expect(res.body.error).toMatchObject({
        code: 'QUOTA_EXCEEDED',
        meta: {
          quota_id: quota,
          metric: 'units',
          unit: 'case',
          limit: 3,
          used: 2,
        },
      });

      await reported(project);
      expect(await currentUsage(quota)).toMatchObject({ count: 3 });
    });

    test('counts one key once, and replays it over a full quota', async () => {
      const project = await freshProject();
      const quota = await createQuota(project, { limit: 1 });
      const first = await reported(project, { idempotency_key: 'same' });

      const replay = await report(project, { idempotency_key: 'same' });
      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(first);
      expect(await currentUsage(quota)).toMatchObject({ count: 1 });
    });

    test('takes the key from the Idempotency-Key header', async () => {
      const project = await freshProject();
      const send = () => {
        return api()
          .post(UNITS)
          .set('Idempotency-Key', 'by-header')
          .send({ project_id: project, unit: 'case' });
      };
      expect((await send()).status).toBe(201);
      expect((await send()).status).toBe(200);
    });

    test('refuses a key reused for another report', async () => {
      const project = await freshProject();
      await reported(project, { idempotency_key: 'same' });
      for (const other of [{ quantity: 2 }, { unit: 'document' }]) {
        const res = await report(project, {
          idempotency_key: 'same',
          ...other,
        });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      }
    });

    test('counts one key apart in each project', async () => {
      const [one, two] = [await freshProject(), await freshProject()];
      await reported(one, { idempotency_key: 'same' });
      await reported(two, { idempotency_key: 'same' });
    });

    test('admits no more than the limit at once', async () => {
      const project = await freshProject();
      await createQuota(project, { limit: 2 });
      const statuses = await Promise.all(
        Array.from({ length: 6 }, async () => {
          return (await report(project)).status;
        })
      );
      expect(statuses.sort()).toEqual([201, 201, 429, 429, 429, 429]);
    });

    test('counts one key once when its retries arrive at once', async () => {
      const project = await freshProject();
      const quota = await createQuota(project);
      const statuses = await Promise.all(
        Array.from({ length: 4 }, async () => {
          return (await report(project, { idempotency_key: 'same' })).status;
        })
      );
      expect(statuses.sort()).toEqual([200, 200, 200, 201]);
      expect(await currentUsage(quota)).toMatchObject({ count: 1 });
    });

    test('a monitor quota counts the excess and fires once', async () => {
      const project = await freshProject();
      const quota = await createQuota(project, { limit: 1, mode: 'monitor' });
      for (let i = 0; i < 3; i += 1) await reported(project);

      const read = await allowance(project);
      expect(read.allowed).toBe(true);
      expect(read.quotas).toEqual([
        expect.objectContaining({ used: 3, remaining: 0, excess: 2 }),
      ]);
      const breaches = await db.AuditEntry.findAll({
        where: {
          action: 'quotas:MonitorBreach',
          resourcePublicId: quota,
          outcome: 'success',
        },
      });
      expect(breaches).toHaveLength(1);
      expect(breaches[0].detail).toMatchObject({ unit: 'case' });
    });

    test('a window turn frees the quota', async () => {
      const project = await freshProject();
      const quota = await createQuota(project, { limit: 1 });
      await reported(project, { idempotency_key: 'last-month' });
      expect((await report(project)).status).toBe(429);

      const row = await db.Project.findOne({ where: { publicId: project } });
      await db.sequelize.query(
        `UPDATE quota_unit_reports SET created_at = created_at - interval '32 days'
          WHERE project_id = :projectId`,
        { replacements: { projectId: Number(row?.get('id')) } }
      );

      expect(await currentUsage(quota)).toMatchObject({ count: 0 });
      await reported(project);
      const replay = await report(project, { idempotency_key: 'last-month' });
      expect(replay.status).toBe(200);
    });

    test('counts only the unit the quota names', async () => {
      const project = await freshProject();
      const quota = await createQuota(project, { limit: 1 });
      await reported(project, { unit: 'document', quantity: 5 });
      expect(await currentUsage(quota)).toMatchObject({ count: 0 });
      await reported(project);
    });

    test('a group has one budget, whichever member the unit is of', async () => {
      const project = await freshProject();
      const [ana, bia] = [
        await createActor(project),
        await createActor(project),
      ];
      const clinic = await createGroup(project, [ana, bia]);
      const other = await createGroup(project, [ana]);
      const quota = await createQuota(project, {
        scope: 'actor_group',
        scope_ref: clinic,
      });

      await reported(project, { actor_id: ana, actor_group_id: clinic });
      await reported(project, { actor_id: bia, actor_group_id: clinic });
      const res = await report(project, { actor_group_id: clinic });
      expect(res.status).toBe(429);
      expect(res.body.error.meta.quota_id).toBe(quota);

      await reported(project, { actor_id: ana, actor_group_id: other });
      await reported(project, { actor_id: ana });
      expect(await currentUsage(quota)).toMatchObject({ count: 2 });
    });

    test('a null scope_ref is one budget per actor', async () => {
      const project = await freshProject();
      const [ana, bia] = [
        await createActor(project),
        await createActor(project),
      ];
      const quota = await createQuota(project, { scope: 'actor', limit: 1 });

      await reported(project, { actor_id: ana });
      expect((await report(project, { actor_id: ana })).status).toBe(429);
      await reported(project, { actor_id: bia });
      expect(await currentUsage(quota)).toBeNull();
    });

    test.each([
      ['no key', { idempotency_key: undefined }],
      ['no unit', { unit: undefined }],
      ['a unit that is no name', { unit: 'Cas e' }],
      ['a quantity of zero', { quantity: 0 }],
      ['a fractional quantity', { quantity: 1.5 }],
      ['another project’s group', { actor_group_id: 'agrp_missing' }],
    ])('refuses %s', async (_name, body) => {
      const project = await freshProject();
      const res = await report(project, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('refuses an actor that is not of the project or the group', async () => {
      const project = await freshProject();
      const stranger = await createActor(await freshProject());
      const missing = await report(project, { actor_id: stranger });
      expect(missing.status).toBe(400);
      expect(missing.body.error.code).toBe('ACTOR_NOT_FOUND');

      const res = await report(project, {
        actor_id: await createActor(project),
        actor_group_id: await createGroup(project),
      });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ACTOR_GROUP_MEMBERSHIP_REQUIRED');
    });

    test('answers 401 without a credential and 403 without the action', async () => {
      const body = {
        project_id: readerProject,
        unit: 'case',
        idempotency_key: 'k',
      };
      expect((await testClient.post(UNITS).send(body)).status).toBe(401);
      for (const token of [userToken, noPermToken]) {
        const res = await authenticatedTestClient(token).post(UNITS).send(body);
        expect(res.status).toBe(403);
      }
    });
  });

  describe('GET /api/v1/quotas/units', () => {
    test('says whether a quantity fits and what is left', async () => {
      const project = await freshProject();
      const clinic = await createGroup(project);
      const groups = await createQuota(project, { scope: 'actor_group' });
      const total = await createQuota(project, { limit: 10, mode: 'monitor' });
      await reported(project, { actor_group_id: clinic });
      await reported(project);

      const read = await allowance(project, { actor_group_id: clinic });
      expect(read).toMatchObject({
        project_id: project,
        unit: 'case',
        quantity: 1,
        actor_id: null,
        actor_group_id: clinic,
        allowed: true,
      });
      expect(read.quotas).toHaveLength(2);
      expect(read.quotas).toEqual(
        expect.arrayContaining([
          {
            quota_id: groups,
            subscription_id: null,
            scope: 'actor_group',
            scope_ref: null,
            per_key: false,
            window: 'calendar_month',
            mode: 'enforce',
            limit: 2,
            used: 1,
            remaining: 1,
            excess: 0,
            resets_at: expect.any(String),
          },
          expect.objectContaining({ quota_id: total, used: 2, remaining: 8 }),
        ])
      );

      const over = await allowance(project, {
        actor_group_id: clinic,
        quantity: 2,
      });
      expect(over).toMatchObject({ quantity: 2, allowed: false });
      // Reading counts nothing.
      expect(await currentUsage(total)).toMatchObject({ count: 2 });
    });

    test('allows a unit no quota names', async () => {
      const project = await freshProject();
      expect(await allowance(project)).toMatchObject({
        allowed: true,
        quotas: [],
      });
    });

    test.each([{ unit: 'Cas e' }, { quantity: 0 }, { quantity: 'x' }])(
      'refuses %j',
      async (query) => {
        const res = await api()
          .get(UNITS)
          .query({
            project_id: await freshProject(),
            unit: 'case',
            ...query,
          });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
    );

    test('answers who holds the action only', async () => {
      const query = { project_id: readerProject, unit: 'case' };
      expect((await testClient.get(UNITS).query(query)).status).toBe(401);
      const held = await authenticatedTestClient(userToken)
        .get(UNITS)
        .query(query);
      expect(held.status).toBe(200);
      const refused = await authenticatedTestClient(noPermToken)
        .get(UNITS)
        .query(query);
      expect(refused.status).toBe(403);
    });
  });

  describe('the quota', () => {
    test('answers its unit, one quota per unit', async () => {
      const project = await freshProject();
      const id = await createQuota(project);
      await createQuota(project, { unit: 'document' });
      const same = await api().post('/api/v1/quotas').send(quotaBody(project));
      expect(same.status).toBe(409);
      expect(same.body.error.code).toBe('QUOTA_CONFLICT');
      const res = await api().get(`/api/v1/quotas/${id}`);
      expect(res.body).toMatchObject({ metric: 'units', unit: 'case' });
    });

    test.each([
      ['units without a unit', { unit: undefined }],
      ['a unit that is no name', { unit: 'Cas e' }],
      ['a unit on another metric', { metric: 'tokens' }],
      ['a fractional limit', { limit: 1.5 }],
      ['a scope units are not counted for', { scope: 'agent' }],
      ['an unknown window', { window: 'forever' }],
    ])('refuses %s', async (_name, body) => {
      const res = await api()
        .post('/api/v1/quotas')
        .send(quotaBody(await freshProject(), body));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('a formation declares one and may not change its unit', async () => {
      const project = await freshProject();
      const template = (unit: string) => {
        return {
          resources: {
            Clinic: { type: 'actor_group', properties: { name: 'Clinic' } },
            Plan: {
              type: 'quota',
              properties: {
                scope: 'actor_group',
                scope_ref: { ref: 'Clinic' },
                metric: 'units',
                unit,
                window: 'calendar_month',
                limit: 30,
              },
            },
          },
        };
      };
      const res = await api()
        .post('/api/v1/formations')
        .send({
          project_id: project,
          name: 'plan',
          template: template('case'),
        });
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('active');

      const changed = await api()
        .put(`/api/v1/formations/${res.body.id}`)
        .send({ template: template('document') });
      expect(changed.body.status).toBe('failed');
      const list = await api()
        .get('/api/v1/quotas')
        .query({ project_id: project });
      expect(list.body.data).toEqual([
        expect.objectContaining({ metric: 'units', unit: 'case', limit: 30 }),
      ]);
    });
  });
});
