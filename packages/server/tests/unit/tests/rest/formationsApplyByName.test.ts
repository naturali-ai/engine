import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

const storeTemplate = (description: string) => {
  return {
    resources: {
      Store: {
        type: 'memory_store',
        properties: { name: 'fapply-store', description },
      },
    },
  };
};

const failingTemplate = {
  resources: {
    Broken: {
      type: 'agent',
      properties: {
        name: 'fapply-broken',
        ai_provider_id: 'aip_doesnotexist0000',
      },
    },
  },
};

describe('POST /api/v1/formations/apply', () => {
  let userToken: string;
  let noPermToken: string;
  let projectId: string;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'fapply',
      policyActions: [
        'formations:ApplyFormation',
        'formations:PlanFormation',
        'formations:ListFormations',
        'memories:CreateMemoryStore',
        'memories:GetMemoryStore',
        'memories:UpdateMemoryStore',
        'memories:DeleteMemoryStore',
        'agents:CreateAgent',
        'agents:DeleteAgent',
      ],
    });
    userToken = setup.userToken;
    noPermToken = setup.noPermToken as string;
    projectId = setup.projectId;
  });

  const apply = (args: { name: string; template: unknown; token?: string }) => {
    return authenticatedTestClient(args.token ?? userToken)
      .post('/api/v1/formations/apply')
      .send({
        project_id: projectId,
        name: args.name,
        template: args.template,
      });
  };

  const formationsNamed = async (name: string) => {
    const list = await authenticatedTestClient(userToken)
      .get('/api/v1/formations')
      .query({ project_id: projectId, limit: 100 });
    expect(list.status).toBe(200);
    return (list.body.data as { id: string; name: string }[]).filter((f) => {
      return f.name === name;
    });
  };

  test('creates the formation the name does not hold yet with 201', async () => {
    const res = await apply({
      name: 'fapply-new',
      template: storeTemplate('a'),
    });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      name: 'fapply-new',
      project_id: projectId,
      status: 'active',
    });
    expect(res.body.id).toMatch(/^form_/);
  });

  test('updates the formation that holds the name with 200', async () => {
    const first = await apply({
      name: 'fapply-twice',
      template: storeTemplate('first'),
    });
    const second = await apply({
      name: 'fapply-twice',
      template: storeTemplate('second'),
    });

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.status).toBe('active');
    const store = await authenticatedTestClient(userToken).get(
      `/api/v1/memory-stores/${second.body.resources[0].physical_resource_id}`
    );
    expect(store.body.description).toBe('second');
    expect(await formationsNamed('fapply-twice')).toHaveLength(1);
  });

  test('two concurrent applies of one name leave one formation', async () => {
    const results = await Promise.all([
      apply({ name: 'fapply-race', template: storeTemplate('x') }),
      apply({ name: 'fapply-race', template: storeTemplate('y') }),
    ]);

    // Which apply wins the name is scheduling; the loser updates or conflicts.
    for (const res of results) expect([200, 201, 409]).toContain(res.status);
    expect(
      results.filter((res) => {
        return res.status === 201;
      })
    ).toHaveLength(1);
    expect(await formationsNamed('fapply-race')).toHaveLength(1);
  });

  test('a deploy failure answers status failed', async () => {
    const res = await apply({
      name: 'fapply-failing',
      template: failingTemplate,
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('failed');
    expect(res.body.error).toMatchObject({ code: expect.any(String) });
  });

  test('a template of the wrong shape is 400', async () => {
    const res = await apply({
      name: 'fapply-shape',
      template: { resources: { Bad: { type: 'memory_store' } } },
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(await formationsNamed('fapply-shape')).toHaveLength(0);
  });

  test('401 without a credential', async () => {
    const res = await testClient
      .post('/api/v1/formations/apply')
      .send({ project_id: projectId, name: 'fapply-anon', template: {} });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  test('403 for a caller without formations:ApplyFormation', async () => {
    const res = await apply({
      name: 'fapply-noperm',
      template: storeTemplate('a'),
      token: noPermToken,
    });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  test('403 for a caller without it, on the name a formation holds', async () => {
    const created = await apply({
      name: 'fapply-held',
      template: storeTemplate('a'),
    });
    expect(created.status).toBe(201);

    const res = await apply({
      name: 'fapply-held',
      template: storeTemplate('b'),
      token: noPermToken,
    });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  describe('POST /api/v1/formations/plan with name', () => {
    const plan = (body: Record<string, unknown>) => {
      return authenticatedTestClient(userToken)
        .post('/api/v1/formations/plan')
        .send({ project_id: projectId, ...body });
    };

    test('plans a create for a name no formation holds', async () => {
      const res = await plan({
        name: 'fapply-plan-free',
        template: storeTemplate('a'),
      });

      expect(res.status).toBe(200);
      expect(res.body.changes).toEqual([
        expect.objectContaining({ logical_id: 'Store', action: 'create' }),
      ]);
    });

    test('compares against the formation that holds the name', async () => {
      const created = await apply({
        name: 'fapply-plan-held',
        template: storeTemplate('a'),
      });
      expect(created.status).toBe(201);

      const res = await plan({
        name: 'fapply-plan-held',
        template: storeTemplate('a'),
      });

      expect(res.status).toBe(200);
      expect(res.body.changes).toEqual([
        expect.objectContaining({ logical_id: 'Store', action: 'no_change' }),
      ]);
    });

    test('name and formation_id together are 400', async () => {
      const created = await apply({
        name: 'fapply-plan-both',
        template: storeTemplate('a'),
      });

      const res = await plan({
        name: 'fapply-plan-both',
        formation_id: created.body.id,
        template: storeTemplate('a'),
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });
});
