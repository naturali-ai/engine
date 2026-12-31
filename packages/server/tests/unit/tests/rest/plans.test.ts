import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { asWire, captureEvents } from '../../fixtures/eventCapture';
import { authenticatedTestClient, testClient } from '../../testClient';

/** What a plan names for a subscriber in each state of its subscription. */

const CASES = {
  metric: 'units',
  unit: 'case',
  window: 'calendar_month',
  limit: 30,
};

const NOTHING = { quotas: [], policy_ids: [] };

describe('Plans', () => {
  let setup: Awaited<ReturnType<typeof setupProjectWithUsers>>;
  let policyId: string;
  let readOnly: string;
  let otherPolicy: string;

  const admin = () => {
    return authenticatedTestClient(setup.adminToken);
  };

  const createPolicy = async (projectId: string): Promise<string> => {
    const res = await admin()
      .post('/api/v1/policies')
      .send({
        project_id: projectId,
        document: { statement: [{ effect: 'Allow', action: ['agents:*'] }] },
      });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const states = (overrides: object = {}) => {
    return {
      active: { quotas: [CASES], policy_ids: [] },
      past_due: { quotas: [], policy_ids: [readOnly] },
      ended: { quotas: [], policy_ids: [readOnly] },
      ...overrides,
    };
  };

  const post = (body: object) => {
    return admin()
      .post('/api/v1/plans')
      .send({
        project_id: setup.projectId,
        name: 'Clinic',
        states: states(),
        ...body,
      });
  };

  const createPlan = async (body: object = {}) => {
    const res = await post(body);
    expect(res.status).toBe(201);
    return res.body;
  };

  /** A plan whose `active` state holds these quotas. */
  const withQuotas = (...quotas: object[]) => {
    return post({ states: states({ active: { quotas, policy_ids: [] } }) });
  };

  beforeAll(async () => {
    setup = await setupProjectWithUsers({
      prefix: 'plans',
      policyActions: ['plans:*'],
      createOtherProject: true,
    });
    policyId = await createPolicy(setup.projectId);
    readOnly = await createPolicy(setup.projectId);
    otherPolicy = await createPolicy(setup.otherProjectId as string);
  });

  test('creates, reads, lists, updates and deletes a plan', async () => {
    const plan = await createPlan({ grace_period_seconds: 604800 });
    expect(plan).toMatchObject({
      project_id: setup.projectId,
      name: 'Clinic',
      grace_period_seconds: 604800,
      states: {
        active: {
          quotas: [
            { ...CASES, mode: 'enforce', on_unpriced: null, meter_type: null },
          ],
          policy_ids: [],
        },
        past_due: { quotas: [], policy_ids: [readOnly] },
        ended: { quotas: [], policy_ids: [readOnly] },
      },
    });
    expect(plan.id).toMatch(/^plan_/);
    expect(plan.srn).toBe(`srn:project/${setup.projectId}/plan/${plan.id}`);

    const read = await admin().get(`/api/v1/plans/${plan.id}`);
    expect(read.status).toBe(200);
    expect(read.body).toEqual(plan);

    const list = await admin().get(
      `/api/v1/plans?project_id=${setup.projectId}`
    );
    expect(list.status).toBe(200);
    expect(
      list.body.data.map((row: { id: string }) => {
        return row.id;
      })
    ).toContain(plan.id);

    const updated = await admin()
      .patch(`/api/v1/plans/${plan.id}`)
      .send({
        name: 'Hospital',
        states: { active: { quotas: [], policy_ids: [policyId] } },
      });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({
      name: 'Hospital',
      grace_period_seconds: 604800,
      states: {
        active: { quotas: [], policy_ids: [policyId] },
        past_due: plan.states.past_due,
        ended: plan.states.ended,
      },
    });

    const removed = await admin().delete(`/api/v1/plans/${plan.id}`);
    expect(removed.status).toBe(204);
    const gone = await admin().get(`/api/v1/plans/${plan.id}`);
    expect(gone.status).toBe(404);
  });

  test('without a grace period, past_due applies at once', async () => {
    const plan = await createPlan();
    expect(plan.grace_period_seconds).toBe(0);
  });

  test('stores the posture a cost quota is held to', async () => {
    const res = await withQuotas(
      { metric: 'cost_usd', window: 'calendar_month', limit: 12.5 },
      {
        metric: 'cost_usd',
        window: 'calendar_month',
        limit: 5,
        meter_type: 'llm_tokens',
        on_unpriced: 'allow',
        mode: 'monitor',
      }
    );
    expect(res.status).toBe(201);
    expect(res.body.states.active.quotas).toEqual([
      {
        metric: 'cost_usd',
        unit: null,
        per_key: false,
        window: 'calendar_month',
        limit: 12.5,
        mode: 'enforce',
        on_unpriced: 'block',
        meter_type: null,
      },
      {
        metric: 'cost_usd',
        unit: null,
        per_key: false,
        window: 'calendar_month',
        limit: 5,
        mode: 'monitor',
        on_unpriced: 'allow',
        meter_type: 'llm_tokens',
      },
    ]);
  });

  describe('what a plan limits', () => {
    test.each([
      ['a feature as a zero limit', { ...CASES, limit: 0 }],
      ['a unit without its name', { ...CASES, unit: undefined }],
      ['a metric no subscriber has', { ...CASES, metric: 'requests' }],
      ['a stored total', { metric: 'triggers', window: 'current', limit: 3 }],
      ['tokens held now', { metric: 'tokens', window: 'current', limit: 3 }],
      ['an unknown window', { ...CASES, window: 'forever' }],
      ['an unknown mode', { ...CASES, mode: 'warn' }],
      ['a scope of its own', { ...CASES, scope: 'project' }],
    ])('refuses %s', async (_name, quota) => {
      const res = await withQuotas(quota);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('refuses the same quota twice in one state', async () => {
      const res = await withQuotas(CASES, { ...CASES, limit: 50 });
      expect(res.status).toBe(400);
      expect(res.body.error.meta.field).toBe('states.active.quotas');
    });
  });

  describe('what a plan states', () => {
    test.each([
      ['no ended state', { active: NOTHING, past_due: NOTHING }],
      ['no past_due state', { active: NOTHING, ended: NOTHING }],
      [
        'a state without its policies',
        { active: { quotas: [] }, past_due: NOTHING, ended: NOTHING },
      ],
      [
        'a state without its quotas',
        { active: NOTHING, past_due: NOTHING, ended: { policy_ids: [] } },
      ],
      [
        'an unknown state',
        {
          active: NOTHING,
          past_due: NOTHING,
          ended: NOTHING,
          trialing: NOTHING,
        },
      ],
    ])('refuses %s', async (_name, declared) => {
      const res = await post({ states: declared });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test.each([-1, 1.5, 2 ** 31])(
      'refuses a grace period of %p seconds',
      async (seconds) => {
        const res = await post({ grace_period_seconds: seconds });
        expect(res.status).toBe(400);
      }
    );

    test('refuses a blank name', async () => {
      expect((await post({ name: ' ' })).status).toBe(400);
    });

    test('an update that is refused changes nothing', async () => {
      const plan = await createPlan();
      const res = await admin()
        .patch(`/api/v1/plans/${plan.id}`)
        .send({
          name: 'Changed',
          states: {
            ended: { quotas: [{ ...CASES, limit: 0 }], policy_ids: [] },
          },
        });
      expect(res.status).toBe(400);
      const read = await admin().get(`/api/v1/plans/${plan.id}`);
      expect(read.body).toEqual(plan);
    });
  });

  describe('its features', () => {
    /** A plan whose `active` state lists these features. */
    const withFeatures = (features: unknown) => {
      return post({ states: states({ active: { ...NOTHING, features } }) });
    };

    test('are listed per state, none where none is stated', async () => {
      const plan = await createPlan({
        states: states({
          active: { ...NOTHING, features: ['case_export', 'x2'] },
          ended: { ...NOTHING, features: [] },
        }),
      });
      expect(plan.states).toMatchObject({
        active: { features: ['case_export', 'x2'] },
        past_due: { features: [] },
        ended: { features: [] },
      });
      const read = await admin().get(`/api/v1/plans/${plan.id}`);
      expect(read.body).toEqual(plan);
    });

    test('go with the state an update replaces', async () => {
      const plan = await createPlan({
        states: states({
          active: { ...NOTHING, features: ['case_export'] },
          ended: { ...NOTHING, features: ['history'] },
        }),
      });
      const res = await admin()
        .patch(`/api/v1/plans/${plan.id}`)
        .send({ states: { active: NOTHING } });
      expect(res.status).toBe(200);
      expect(res.body.states.active.features).toEqual([]);
      expect(res.body.states.ended.features).toEqual(['history']);
    });

    test.each<[string, unknown]>([
      ['no list', 'case_export'],
      ['null', null],
      ['a key that is no string', [1]],
      ['an empty key', ['']],
      ['a capital', ['caseExport']],
      ['a hyphen', ['case-export']],
      ['a leading digit', ['2x']],
      ['a trailing line break', ['case\n']],
      ['a key over 64 characters', ['a'.repeat(65)]],
      ['a key twice', ['case_export', 'case_export']],
      [
        'more than 100',
        Array.from({ length: 101 }, (_, index) => {
          return `f${index}`;
        }),
      ],
    ])('refuse %s', async (_name, features) => {
      const res = await withFeatures(features);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('hold 100 keys of 64 characters', async () => {
      const features = Array.from({ length: 100 }, (_, index) => {
        return `f${index}`.padEnd(64, '_');
      });
      const res = await withFeatures(features);
      expect(res.status).toBe(201);
      expect(res.body.states.active.features).toEqual(features);
    });
  });

  test('a change announces the plan as GET answers it', async () => {
    const { id } = await createPlan();
    const announced = await captureEvents({
      type: 'plans.updated',
      where: (event) => {
        return event.resourceId === id;
      },
      settle: true,
      action: async () => {
        const plan = admin().patch(`/api/v1/plans/${id}`);
        expect((await plan.send({ name: ' ' })).status).toBe(400);
        await admin().patch(`/api/v1/plans/${id}`).send({ name: 'Hospital' });
      },
    });
    const { body } = await admin().get(`/api/v1/plans/${id}`);
    expect(announced).toHaveLength(1);
    expect(announced[0]).toMatchObject({
      resourceType: 'plan',
      name: body.srn,
    });
    expect(asWire(announced[0].data)).toEqual(body);
  });

  describe('its policies', () => {
    const naming = (id: string) => {
      return post({
        states: states({ ended: { quotas: [], policy_ids: [id] } }),
      });
    };

    test('refuses one that does not exist or is of another project', async () => {
      const missing = await naming('pol_0000000000000000');
      expect(missing.body.error.code).toBe('POLICY_NOT_FOUND');
      const outside = await naming(otherPolicy);
      expect(outside.body.error.code).toBe('POLICY_OUTSIDE_PROJECT');
    });

    test('the writer holds every grant they carry', async () => {
      const res = await authenticatedTestClient(setup.userToken)
        .post('/api/v1/plans')
        .send({ project_id: setup.projectId, name: 'x', states: states() });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('POLICY_GRANT_NOT_HELD');
    });

    test.each(['active', 'past_due', 'ended'])(
      'a policy its %s state names is not deleted',
      async (state) => {
        const policy = await createPolicy(setup.projectId);
        const plan = await createPlan({
          states: states({ [state]: { quotas: [], policy_ids: [policy] } }),
        });
        const refused = await admin().delete(`/api/v1/policies/${policy}`);
        expect(refused.status).toBe(409);
        expect(refused.body.error.meta.plan_sample).toEqual([plan.id]);

        await admin().delete(`/api/v1/plans/${plan.id}`);
        const freed = await admin().delete(`/api/v1/policies/${policy}`);
        expect(freed.status).toBe(204);
      }
    );
  });

  describe('who reaches it', () => {
    test('no credential is 401', async () => {
      const plan = await createPlan();
      const path = `/api/v1/plans/${plan.id}`;
      const answers = await Promise.all([
        testClient.get('/api/v1/plans'),
        testClient.post('/api/v1/plans').send({}),
        testClient.get(path),
        testClient.patch(path).send({}),
        testClient.delete(path),
      ]);
      for (const res of answers) expect(res.status).toBe(401);
    });

    test('a caller without the permission is 403 or 404', async () => {
      const plan = await createPlan();
      const path = `/api/v1/plans/${plan.id}`;
      const stranger = authenticatedTestClient(setup.noPermToken as string);
      const create = await stranger
        .post('/api/v1/plans')
        .send({ project_id: setup.projectId, name: 'x', states: states() });
      expect(create.status).toBe(403);
      for (const res of [
        await stranger.get(path),
        await stranger.patch(path).send({ name: 'x' }),
        await stranger.delete(path),
      ]) {
        expect([403, 404]).toContain(res.status);
      }
      expect((await admin().get(path)).body).toEqual(plan);
    });
  });
});
