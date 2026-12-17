import { declareDenialCodes, parseDenialCodes } from 'src/errors';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

// An organization's control policy, written by the operator, refuses a
// project key's writes to a task its product stamped: no project policy
// re-allows it, and the refusal answers the Deny's declared code.

const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';
const CODE = 'MANAGED_TASK_READ_ONLY';
const HINT = 'Change the task through the product that manages it.';
const DENIAL = { code: CODE, message: 'This task is managed by its product.' };
const STAMP = { naturali_product: 'track' };
const STAMPED = { StringEquals: { 'iam:SystemTag/naturali_product': 'track' } };

const CONTROL = {
  statement: [
    { effect: 'Allow', action: ['*'], resource: ['*'] },
    {
      effect: 'Deny',
      action: ['tasks:UpdateTask', 'tasks:TransitionTask', 'tasks:DeleteTask'],
      resource: ['*'],
      condition: STAMPED,
      denial: DENIAL,
    },
    {
      effect: 'Deny',
      action: ['tasks:SetTaskPriority'],
      resource: ['*'],
      condition: STAMPED,
    },
  ],
};

const STATES = [{ name: 'todo', initial: true }, { name: 'done' }];
const TRANSITIONS = [{ name: 'finish', from: ['todo'], to: 'done' }];

describe('an operator Deny on a stamped task', () => {
  let adminToken: string;
  let userToken: string;
  let projectKey: string;
  let projectId: string;
  let policyId: string;
  let organizationId: string;
  let stampedWorkflowId: string;
  let previousPrefix: string | undefined;
  let seq = 0;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };
  const tenant = () => {
    return authenticatedTestClient(userToken);
  };
  const keyed = () => {
    return authenticatedTestClient(projectKey);
  };
  const unique = (label: string) => {
    seq += 1;
    return `taskctl-${label}-${seq}`;
  };

  const createWorkflow = async () => {
    const res = await tenant()
      .post('/api/v1/workflows')
      .send({
        project_id: projectId,
        name: unique('flow'),
        states: STATES,
        transitions: TRANSITIONS,
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  /** A workflow a formation the operator stamped declares. */
  const createStampedWorkflow = async () => {
    const created = await tenant()
      .post('/api/v1/formations')
      .send({
        project_id: projectId,
        name: unique('stack'),
        template: { resources: {} },
      });
    expect(created.status).toBe(201);
    const formationPath = `/api/v1/formations/${created.body.id}`;
    const stamped = await admin()
      .put(`${formationPath}/system-tags`)
      .send(STAMP);
    expect(stamped.status).toBe(200);
    const applied = await tenant()
      .put(formationPath)
      .send({
        template: {
          resources: {
            Flow: {
              type: 'workflow',
              properties: {
                name: unique('formation-flow'),
                states: STATES,
                transitions: TRANSITIONS,
              },
            },
          },
        },
      });
    expect(applied.status).toBe(200);
    const [resource] = applied.body.resources as {
      physical_resource_id: string;
    }[];
    return resource.physical_resource_id;
  };

  const createTask = async (workflowId: string) => {
    const res = await keyed()
      .post('/api/v1/tasks')
      .send({ project_id: projectId, workflow_id: workflowId, title: 'x' });
    expect(res.status).toBe(201);
    return res.body as { id: string; system_tags: Record<string, string> };
  };

  const createStampedTask = async () => {
    const task = await createTask(stampedWorkflowId);
    expect(task.system_tags).toEqual(STAMP);
    return task.id;
  };

  const titleOf = async (taskId: string) => {
    const res = await keyed().get(`/api/v1/tasks/${taskId}`);
    expect(res.status).toBe(200);
    return res.body.title as string;
  };

  const expectDeclaredDenial = (args: {
    res: { status: number; body: { error: unknown } };
    action: string;
  }) => {
    expect(args.res.status).toBe(403);
    expect(args.res.body.error).toMatchObject({
      code: CODE,
      message: DENIAL.message,
      hint: HINT,
      meta: {
        action: args.action,
        denied_by: { type: 'organization', id: organizationId },
      },
    });
  };

  beforeAll(async () => {
    previousPrefix = process.env[PREFIX_ENV];
    process.env[PREFIX_ENV] = 'naturali_';
    declareDenialCodes({
      codes: parseDenialCodes({
        config: { denial_codes: [{ code: CODE, hint: HINT }] },
        source: 'test',
      }),
    });
    const setup = await setupProjectWithUsers({
      prefix: 'taskctl',
      policyActions: [
        'workflows:*',
        'tasks:*',
        'formations:*',
        'tools:CallTool',
        'tools:GetTool',
        'triggers:*',
      ],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;
    policyId = setup.policyId;
    const minted = await tenant()
      .post('/api/v1/api-keys')
      .send({ name: 'project', project_id: projectId });
    expect(minted.status).toBe(201);
    projectKey = minted.body.key;
    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: 'Product', owner_id: setup.userId });
    expect(organization.status).toBe(201);
    organizationId = organization.body.id;
    const added = await admin().put(
      `/api/v1/organizations/${organizationId}/projects/${projectId}`
    );
    expect(added.status).toBe(204);
    const control = await admin()
      .post('/api/v1/policies')
      .send({ document: CONTROL });
    expect(control.status).toBe(201);
    const attached = await admin()
      .patch(`/api/v1/organizations/${organizationId}`)
      .send({ control_policy_ids: [control.body.id] });
    expect(attached.status).toBe(200);
    stampedWorkflowId = await createStampedWorkflow();
  });

  afterAll(() => {
    declareDenialCodes({ codes: new Map() });
    if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
    else process.env[PREFIX_ENV] = previousPrefix;
  });

  test('a project key updates a task no product stamped', async () => {
    const task = await createTask(await createWorkflow());

    const res = await keyed()
      .patch(`/api/v1/tasks/${task.id}`)
      .send({ title: 'renamed' });

    expect(res.status).toBe(200);
    expect(res.body.title).toBe('renamed');
  });

  test('a call without a credential is 401', async () => {
    const taskId = await createStampedTask();

    const res = await testClient
      .patch(`/api/v1/tasks/${taskId}`)
      .send({ title: 'renamed' });

    expect(res.status).toBe(401);
  });

  test("the project's Allow does not re-allow a project key's update", async () => {
    const taskId = await createStampedTask();

    const res = await keyed()
      .patch(`/api/v1/tasks/${taskId}`)
      .send({ title: 'renamed' });

    expectDeclaredDenial({ res, action: 'tasks:UpdateTask' });
    expect(await titleOf(taskId)).toBe('x');
  });

  test('a transition answers the declared code', async () => {
    const taskId = await createStampedTask();

    const res = await keyed()
      .post(`/api/v1/tasks/${taskId}/transitions`)
      .send({ transition: 'finish' });

    expectDeclaredDenial({ res, action: 'tasks:TransitionTask' });
  });

  test('a delete answers the declared code', async () => {
    const taskId = await createStampedTask();

    const res = await keyed().delete(`/api/v1/tasks/${taskId}`);

    expectDeclaredDenial({ res, action: 'tasks:DeleteTask' });
    expect(await titleOf(taskId)).toBe('x');
  });

  test('a Deny declaring no code answers 403 FORBIDDEN', async () => {
    const taskId = await createStampedTask();

    const res = await keyed()
      .put(`/api/v1/tasks/${taskId}/priority`)
      .send({ priority: 'high' });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: 'FORBIDDEN',
      meta: {
        action: 'tasks:SetTaskPriority',
        denied_by: { type: 'organization', id: organizationId },
      },
    });
  });

  test('a builtin tool call answers the declared code', async () => {
    const taskId = await createStampedTask();
    const tool = await admin()
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: unique('update-task-tool'),
        type: 'builtin',
        actions: ['update-task'],
      });
    expect(tool.status).toBe(201);

    const res = await keyed()
      .post(`/api/v1/tools/${tool.body.id}/call`)
      .send({
        action: 'update-task',
        input: { task_id: taskId, title: 'renamed' },
      });

    expectDeclaredDenial({ res, action: 'tasks:UpdateTask' });
    expect(await titleOf(taskId)).toBe('x');
  });

  test("a trigger's own policies do not re-allow the update", async () => {
    const taskId = await createStampedTask();
    const tool = await admin()
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: unique('trigger-tool'),
        type: 'builtin',
        actions: ['update-task'],
      });
    expect(tool.status).toBe(201);
    const trigger = await admin()
      .post('/api/v1/triggers')
      .send({
        project_id: projectId,
        name: unique('trigger'),
        type: 'manual',
        target_type: 'tool',
        target_id: tool.body.id,
        action: 'update-task',
        input: { task_id: taskId, title: 'renamed' },
        policy_ids: [policyId],
      });
    expect(trigger.status).toBe(201);

    const fired = await keyed()
      .post(`/api/v1/triggers/${trigger.body.id}/fire`)
      .send({});

    expect(fired.status).toBe(200);
    expect(fired.body.status).toBe('failed');
    expect(fired.body.error).toMatchObject({ code: CODE });
    expect(await titleOf(taskId)).toBe('x');
  });

  test('the operator still updates the task', async () => {
    const taskId = await createStampedTask();

    const res = await admin()
      .patch(`/api/v1/tasks/${taskId}`)
      .send({ title: 'renamed' });

    expect(res.status).toBe(200);
    expect(res.body.title).toBe('renamed');
  });
});
