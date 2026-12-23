import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { authenticatedTestClient } from '../../testClient';

describe('POST /api/v1/formations/plan summarises what would change', () => {
  let userToken: string;
  let projectId: string;

  const templateWith = (args: {
    description: string;
    tags?: Record<string, string>;
  }) => {
    return {
      resources: {
        Store: {
          type: 'memory_store',
          properties: {
            name: 'plan-summary-store',
            description: args.description,
            tags: args.tags ?? { team: 'core' },
          },
        },
        Notes: {
          type: 'memory_store',
          properties: { name: 'plan-summary-notes' },
        },
      },
    };
  };

  const noEchoTemplate = {
    parameters: { Description: { type: 'string', no_echo: true } },
    resources: {
      Store: {
        type: 'memory_store',
        properties: {
          name: 'plan-summary-hidden',
          description: { param: 'Description' },
        },
      },
    },
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'fplansum',
      policyActions: [
        'formations:PlanFormation',
        'formations:CreateFormation',
        'memories:CreateMemoryStore',
        'memories:GetMemoryStore',
      ],
    });
    userToken = setup.userToken;
    projectId = setup.projectId;
  });

  const deploy = async (args: {
    name: string;
    template: Record<string, unknown>;
    parameters?: Record<string, string>;
  }): Promise<string> => {
    const created = await authenticatedTestClient(userToken)
      .post('/api/v1/formations')
      .send({ project_id: projectId, ...args });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('active');
    return created.body.id as string;
  };

  const plan = (body: Record<string, unknown>) => {
    return authenticatedTestClient(userToken)
      .post('/api/v1/formations/plan')
      .send({ project_id: projectId, ...body });
  };

  test('an unchanged template plans every resource no_change and nothing to change', async () => {
    const template = templateWith({ description: 'first' });
    const formationId = await deploy({ name: 'plan-sum-same', template });

    const res = await plan({ formation_id: formationId, template });

    expect(res.status).toBe(200);
    expect(res.body.has_changes).toBe(false);
    expect(
      res.body.changes.map((change: { action: string }) => {
        return change.action;
      })
    ).toEqual(['no_change', 'no_change']);
    for (const change of res.body.changes) {
      expect(change.changed_properties).toBeUndefined();
    }
  });

  test('one edited property plans that resource update naming its path', async () => {
    const formationId = await deploy({
      name: 'plan-sum-edit',
      template: templateWith({ description: 'first' }),
    });

    const res = await plan({
      formation_id: formationId,
      template: templateWith({ description: 'second' }),
    });

    expect(res.status).toBe(200);
    expect(res.body.has_changes).toBe(true);
    const byId = Object.fromEntries(
      res.body.changes.map((change: { logical_id: string }) => {
        return [change.logical_id, change];
      })
    );
    expect(byId.Store).toMatchObject({
      action: 'update',
      changed_properties: [
        { path: 'description', before: 'first', after: 'second' },
      ],
    });
    expect(byId.Notes.action).toBe('no_change');
  });

  test('an edit inside an object names the nested path', async () => {
    const formationId = await deploy({
      name: 'plan-sum-nested',
      template: templateWith({ description: 'same' }),
    });

    const res = await plan({
      formation_id: formationId,
      template: templateWith({
        description: 'same',
        tags: { team: 'core', tier: 'gold' },
      }),
    });

    expect(res.status).toBe(200);
    const store = res.body.changes.find((change: { logical_id: string }) => {
      return change.logical_id === 'Store';
    });
    expect(store.changed_properties).toEqual([
      { path: 'tags.tier', before: null, after: 'gold' },
    ]);
  });

  test('a template with no formation to compare plans creates', async () => {
    const res = await plan({
      template: templateWith({ description: 'new' }),
    });

    expect(res.status).toBe(200);
    expect(res.body.has_changes).toBe(true);
    expect(
      res.body.changes.map((change: { action: string }) => {
        return change.action;
      })
    ).toEqual(['create', 'create']);
  });

  test('a removed resource plans a delete and something to change', async () => {
    const formationId = await deploy({
      name: 'plan-sum-removed',
      template: templateWith({ description: 'kept' }),
    });
    const { Store } = templateWith({ description: 'kept' }).resources;

    const res = await plan({
      formation_id: formationId,
      template: { resources: { Store } },
    });

    expect(res.status).toBe(200);
    expect(res.body.has_changes).toBe(true);
    expect(res.body.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ logical_id: 'Notes', action: 'delete' }),
      ])
    );
  });

  test('a changed no_echo value is masked in the changed path and everywhere else', async () => {
    const deployed = secretSentinel({ label: 'plan-sum-deployed' });
    const planned = secretSentinel({ label: 'plan-sum-planned' });
    const formationId = await deploy({
      name: 'plan-sum-no-echo',
      template: noEchoTemplate,
      parameters: { Description: deployed },
    });

    const res = await plan({
      formation_id: formationId,
      template: noEchoTemplate,
      parameters: { Description: planned },
    });

    expect(res.status).toBe(200);
    expect(res.body.changes[0]).toMatchObject({
      action: 'update',
      changed_properties: [
        {
          path: 'description',
          before: { no_echo: true },
          after: { no_echo: true },
        },
      ],
    });
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(deployed);
    expect(serialized).not.toContain(planned);
  });
});
