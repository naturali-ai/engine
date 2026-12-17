import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';

const STATES = [{ name: 'todo', initial: true }, { name: 'done' }];
const TRANSITIONS = [{ name: 'finish', from: ['todo'], to: 'done' }];

/**
 * Workflows and tasks carry `tags` and `system_tags`; a resource a formation
 * creates takes the formation's operator system tags, and a task takes its
 * workflow's on every create path.
 */
describe('tags and system tags on workflows and tasks', () => {
  let adminToken: string;
  let userToken: string;
  let noPermToken: string;
  let policyId: string;
  let projectId: string;
  let previousPrefix: string | undefined;
  let seq = 0;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };
  const tenant = () => {
    return authenticatedTestClient(userToken);
  };
  const unique = (label: string) => {
    seq += 1;
    return `worktags-${label}-${seq}`;
  };

  const workflowBody = (extra: Record<string, unknown> = {}) => {
    return {
      project_id: projectId,
      name: unique('flow'),
      states: STATES,
      transitions: TRANSITIONS,
      ...extra,
    };
  };

  const createWorkflow = async (extra: Record<string, unknown> = {}) => {
    const res = await tenant()
      .post('/api/v1/workflows')
      .send(workflowBody(extra));
    expect(res.status).toBe(201);
    return res.body as { id: string };
  };

  const createTask = async (workflowId: string) => {
    const res = await tenant()
      .post('/api/v1/tasks')
      .send({ project_id: projectId, workflow_id: workflowId, title: 'x' });
    expect(res.status).toBe(201);
    return res.body as { id: string; system_tags: Record<string, string> };
  };

  const systemTagsOfTask = async (taskId: string) => {
    const res = await tenant().get(`/api/v1/tasks/${taskId}`);
    expect(res.status).toBe(200);
    return res.body.system_tags;
  };

  /** A workflow its formation stamped with `{ platform_product: 'track' }`. */
  const stampedFormationWorkflow = async () => {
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
      .send({ platform_product: 'track' });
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

  const createTaskTool = async () => {
    const res = await admin()
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: unique('create-task-tool'),
        type: 'builtin',
        actions: ['create-task'],
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const taskInput = (workflowId: string) => {
    return { project_id: projectId, workflow_id: workflowId, title: 'tool' };
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'worktags',
      policyActions: [
        'workflows:*',
        'tasks:*',
        'formations:*',
        'tools:CallTool',
        'tools:GetTool',
        'triggers:*',
        'orchestrations:*',
      ],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    noPermToken = setup.noPermToken!;
    policyId = setup.policyId!;
    projectId = setup.projectId;
  });

  beforeEach(() => {
    previousPrefix = process.env[PREFIX_ENV];
    process.env[PREFIX_ENV] = 'platform_';
  });

  afterEach(() => {
    if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
    else process.env[PREFIX_ENV] = previousPrefix;
  });

  describe('POST /api/v1/workflows', () => {
    test('stores tags and reads an empty system_tags bag', async () => {
      const res = await tenant()
        .post('/api/v1/workflows')
        .send(workflowBody({ tags: { team: 'ops' } }));

      expect(res.status).toBe(201);
      expect(res.body.tags).toEqual({ team: 'ops' });
      expect(res.body.system_tags).toEqual({});
    });

    test('a body naming system_tags is refused with 400', async () => {
      const res = await tenant()
        .post('/api/v1/workflows')
        .send(workflowBody({ system_tags: { platform_product: 'track' } }));

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('a tags value that is not a string is refused with 400', async () => {
      const res = await tenant()
        .post('/api/v1/workflows')
        .send(workflowBody({ tags: { team: 1 } }));

      expect(res.status).toBe(400);
    });

    test('unauthenticated is 401', async () => {
      const res = await testClient
        .post('/api/v1/workflows')
        .send(workflowBody({ tags: { team: 'ops' } }));

      expect(res.status).toBe(401);
    });

    test('a caller without permission is 403', async () => {
      const res = await authenticatedTestClient(noPermToken)
        .post('/api/v1/workflows')
        .send(workflowBody({ tags: { team: 'ops' } }));

      expect(res.status).toBe(403);
    });
  });

  describe('PATCH /api/v1/workflows/{workflow_id}', () => {
    test('replaces the tags without a new version', async () => {
      const workflow = await createWorkflow({ tags: { team: 'ops' } });

      const res = await tenant()
        .patch(`/api/v1/workflows/${workflow.id}`)
        .send({ tags: { team: 'sales' } });

      expect(res.status).toBe(200);
      expect(res.body.tags).toEqual({ team: 'sales' });
      expect(res.body.version).toBe(1);
    });

    test('a body naming system_tags is refused with 400', async () => {
      const workflow = await createWorkflow();

      const res = await tenant()
        .patch(`/api/v1/workflows/${workflow.id}`)
        .send({ system_tags: { platform_product: 'track' } });

      expect(res.status).toBe(400);
    });

    test('a caller without permission is 404', async () => {
      const workflow = await createWorkflow();

      const res = await authenticatedTestClient(noPermToken)
        .patch(`/api/v1/workflows/${workflow.id}`)
        .send({ tags: { team: 'sales' } });

      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/v1/tasks', () => {
    test('stores tags, read back on the task', async () => {
      const workflow = await createWorkflow();

      const res = await tenant()
        .post('/api/v1/tasks')
        .send({
          project_id: projectId,
          workflow_id: workflow.id,
          title: 'tagged',
          tags: { team: 'ops' },
        });

      expect(res.status).toBe(201);
      expect(res.body.tags).toEqual({ team: 'ops' });
      const read = await tenant().get(`/api/v1/tasks/${res.body.id}`);
      expect(read.body.tags).toEqual({ team: 'ops' });
    });

    test('a body naming system_tags is refused with 400', async () => {
      const workflow = await createWorkflow();

      const res = await tenant()
        .post('/api/v1/tasks')
        .send({
          project_id: projectId,
          workflow_id: workflow.id,
          title: 'stamped',
          system_tags: { platform_product: 'track' },
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('unauthenticated is 401', async () => {
      const res = await testClient
        .post('/api/v1/tasks')
        .send({ workflow_id: 'wf_none', title: 'x', tags: { team: 'ops' } });

      expect(res.status).toBe(401);
    });

    test('a task on an unstamped workflow reads an empty system_tags bag', async () => {
      const workflow = await createWorkflow();

      const task = await createTask(workflow.id);

      expect(task.system_tags).toEqual({});
    });
  });

  describe('PATCH /api/v1/tasks/{task_id}', () => {
    test('replaces the tags', async () => {
      const workflow = await createWorkflow();
      const task = await createTask(workflow.id);

      const res = await tenant()
        .patch(`/api/v1/tasks/${task.id}`)
        .send({ tags: { team: 'sales' } });

      expect(res.status).toBe(200);
      expect(res.body.tags).toEqual({ team: 'sales' });
    });

    test('a body naming system_tags is refused with 400', async () => {
      const workflow = await createWorkflow();
      const task = await createTask(workflow.id);

      const res = await tenant()
        .patch(`/api/v1/tasks/${task.id}`)
        .send({ system_tags: { platform_product: 'track' } });

      expect(res.status).toBe(400);
    });

    test('a caller without permission is 404', async () => {
      const workflow = await createWorkflow();
      const task = await createTask(workflow.id);

      const res = await authenticatedTestClient(noPermToken)
        .patch(`/api/v1/tasks/${task.id}`)
        .send({ tags: { team: 'sales' } });

      expect(res.status).toBe(404);
    });
  });

  describe('a formation stamped with operator system tags', () => {
    test('stamps the workflow its apply creates', async () => {
      const workflowId = await stampedFormationWorkflow();

      const res = await tenant().get(`/api/v1/workflows/${workflowId}`);

      expect(res.status).toBe(200);
      expect(res.body.system_tags).toEqual({ platform_product: 'track' });
    });

    test('a task created over REST on its workflow inherits them', async () => {
      const workflowId = await stampedFormationWorkflow();

      const task = await createTask(workflowId);

      expect(task.system_tags).toEqual({ platform_product: 'track' });
      expect(await systemTagsOfTask(task.id)).toEqual({
        platform_product: 'track',
      });
    });

    test('a task created by a builtin tool call inherits them', async () => {
      const workflowId = await stampedFormationWorkflow();
      const toolId = await createTaskTool();

      const res = await tenant()
        .post(`/api/v1/tools/${toolId}/call`)
        .send({ action: 'create-task', input: taskInput(workflowId) });

      expect(res.status).toBe(200);
      expect(await systemTagsOfTask(res.body.id)).toEqual({
        platform_product: 'track',
      });
    });

    test('a task created by a trigger firing inherits them', async () => {
      const workflowId = await stampedFormationWorkflow();
      const toolId = await createTaskTool();
      const trigger = await tenant()
        .post('/api/v1/triggers')
        .send({
          project_id: projectId,
          name: unique('trigger'),
          type: 'manual',
          target_type: 'tool',
          target_id: toolId,
          action: 'create-task',
          input: taskInput(workflowId),
          policy_ids: [policyId],
        });
      expect(trigger.status).toBe(201);

      const fired = await tenant()
        .post(`/api/v1/triggers/${trigger.body.id}/fire`)
        .send({});

      expect(fired.status).toBe(200);
      expect(fired.body.result.status).toBe('completed');
      const taskId = fired.body.result.output.id as string;
      expect(await systemTagsOfTask(taskId)).toEqual({
        platform_product: 'track',
      });
    });

    test('a task created by an orchestration run inherits them', async () => {
      const workflowId = await stampedFormationWorkflow();
      const toolId = await createTaskTool();
      const orchestration = await tenant()
        .post('/api/v1/orchestrations')
        .send({
          project_id: projectId,
          name: unique('orch'),
          nodes: [
            {
              id: 'create',
              type: 'tool',
              tool_id: toolId,
              operation_id: 'create-task',
              input_mapping: taskInput(workflowId),
              state_mapping: { task_id: { var: 'output.id' } },
            },
          ],
          edges: [],
        });
      expect(orchestration.status).toBe(201);

      const run = await tenant().post('/api/v1/orchestration-runs').send({
        wait: true,
        orchestration_id: orchestration.body.id,
        input: {},
      });

      expect(run.status).toBe(201);
      expect(run.body.status).toBe('completed');
      expect(await systemTagsOfTask(run.body.state.task_id)).toEqual({
        platform_product: 'track',
      });
    });

    test('with no prefix configured, nothing is inherited', async () => {
      const workflowId = await stampedFormationWorkflow();
      delete process.env[PREFIX_ENV];

      const task = await createTask(workflowId);

      expect(task.system_tags).toEqual({});
    });
  });
});
