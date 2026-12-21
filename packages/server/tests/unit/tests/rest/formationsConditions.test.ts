import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/**
 * A resource whose `condition` is false is left out of the deploy with every
 * list entry and output naming it; the stored template keeps it, so a later
 * deploy that makes the condition true creates it, and one that makes it
 * false again deletes it.
 */
describe('Formation conditions', () => {
  let userToken: string;
  let projectId: string;
  let formationSeq = 0;

  const template = {
    parameters: {
      ClientId: { type: 'string', default: '', use_previous_value: true },
    },
    conditions: {
      HasClient: { not: { equals: [{ param: 'ClientId' }, ''] } },
    },
    resources: {
      Base: { type: 'memory_store', properties: { name: 'cond-base' } },
      Guarded: {
        type: 'memory_store',
        condition: 'HasClient',
        properties: { name: { sub: 'cond-${ClientId}' } },
        depends_on: ['Base'],
      },
    },
    outputs: {
      base_id: { ref: 'Base' },
      guarded_id: { ref: 'Guarded' },
    },
  };

  const client = () => {
    return authenticatedTestClient(userToken);
  };

  const logicalIdsOf = (body: {
    resources: { logical_id: string; status: string }[];
  }) => {
    return body.resources
      .filter((resource) => {
        return resource.status !== 'deleted';
      })
      .map((resource) => {
        return resource.logical_id;
      })
      .sort();
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'fconditions',
      policyActions: [
        'formations:ValidateFormation',
        'formations:PlanFormation',
        'formations:CreateFormation',
        'formations:GetFormation',
        'formations:UpdateFormation',
        'memories:CreateMemoryStore',
        'memories:GetMemoryStore',
        'memories:UpdateMemoryStore',
        'memories:DeleteMemoryStore',
      ],
    });
    userToken = setup.userToken;
    projectId = setup.projectId;
  });

  test('validate warns which resources the defaults leave out', async () => {
    const res = await client()
      .post('/api/v1/formations/validate')
      .send({ template });
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(res.body.warnings).toContainEqual(
      expect.objectContaining({ path: 'resources.Guarded' })
    );
  });

  test('validate refuses a resource naming an undeclared condition', async () => {
    const res = await client()
      .post('/api/v1/formations/validate')
      .send({
        template: {
          ...template,
          resources: {
            ...template.resources,
            Base: { ...template.resources.Base, condition: 'Nope' },
          },
        },
      });
    expect(res.body.valid).toBe(false);
    expect(res.body.errors).toContainEqual(
      expect.objectContaining({ path: 'resources.Base.condition' })
    );
  });

  test('plan names what a condition leaves out and plans nothing for it', async () => {
    const res = await client()
      .post('/api/v1/formations/plan')
      .send({ project_id: projectId, template });
    expect(res.status).toBe(200);
    expect(res.body.left_out).toEqual([
      { logical_id: 'Guarded', condition: 'HasClient' },
    ]);
    expect(
      res.body.changes.map((change: { logical_id: string }) => {
        return change.logical_id;
      })
    ).toEqual(['Base']);
  });

  test('a condition made true creates the resource; false again deletes it', async () => {
    formationSeq += 1;
    const created = await client()
      .post('/api/v1/formations')
      .send({
        project_id: projectId,
        name: `conditions-${formationSeq}`,
        template,
      });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('active');
    expect(logicalIdsOf(created.body)).toEqual(['Base']);
    expect(Object.keys(created.body.outputs)).toEqual(['base_id']);
    expect(created.body.template.conditions).toEqual(template.conditions);

    const on = await client()
      .put(`/api/v1/formations/${created.body.id}`)
      .send({ template, parameters: { ClientId: 'abc' } });
    expect(on.status).toBe(200);
    expect(on.body.status).toBe('active');
    expect(logicalIdsOf(on.body)).toEqual(['Base', 'Guarded']);
    expect(Object.keys(on.body.outputs).sort()).toEqual([
      'base_id',
      'guarded_id',
    ]);

    // An omitted `use_previous_value` parameter keeps the last deploy's value.
    const kept = await client()
      .put(`/api/v1/formations/${created.body.id}`)
      .send({ template });
    expect(kept.status).toBe(200);
    expect(logicalIdsOf(kept.body)).toEqual(['Base', 'Guarded']);

    const off = await client()
      .put(`/api/v1/formations/${created.body.id}`)
      .send({ template, parameters: { ClientId: '' } });
    expect(off.status).toBe(200);
    expect(off.body.status).toBe('active');
    expect(logicalIdsOf(off.body)).toEqual(['Base']);
    const store = await client().get(
      `/api/v1/memory-stores/${on.body.outputs.guarded_id}`
    );
    expect(store.status).toBe(404);
  });

  test('a single reference to a left-out resource is refused with 400', async () => {
    formationSeq += 1;
    const res = await client()
      .post('/api/v1/formations')
      .send({
        project_id: projectId,
        name: `conditions-${formationSeq}`,
        template: {
          ...template,
          resources: {
            // Without `depends_on`, so the reference below is not a cycle.
            Guarded: { ...template.resources.Guarded, depends_on: [] },
            Base: {
              type: 'memory_store',
              properties: {
                name: 'cond-base',
                description: { sub: 'next to ${Guarded}' },
              },
            },
          },
        },
      });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.message).toContain("'Guarded'");
  });
});
