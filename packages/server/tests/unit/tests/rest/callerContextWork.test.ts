import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { pollGet } from '../../fixtures/poll';
import { authenticatedTestClient, loginAs } from '../../testClient';

/**
 * Work a request starts runs under the caller context the request asserted:
 * a task dispatch's write passes a Deny conditioned on the product only when
 * the task was created with the header, and a resume never adds one.
 */
const HEADER = 'X-Naturali-Engine-Caller-Context';

describe('caller context of started work', () => {
  let adminToken: string;
  let projectId: string;
  /** A project key whose actor writes are denied outside the product. */
  let deniedKey: string;
  let workflowId: string;
  /** Idles until `start` moves it into the dispatching state. */
  let idleWorkflowId: string;

  const as = (token: string) => {
    return authenticatedTestClient(token);
  };

  const contextToken = async () => {
    const res = await as(adminToken)
      .post('/api/v1/iam/caller-context-tokens')
      .send({ project_id: projectId, context: { product: 'devanity' } });
    expect(res.status).toBe(201);
    return res.body.token as string;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'ctxwork',
      policyActions: [],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;

    const user = await as(adminToken)
      .post('/api/v1/users')
      .send({ username: 'ctxworkdenied', password: 'ctxworkdeniedpass' });
    const policy = await as(adminToken)
      .post('/api/v1/policies')
      .send({
        document: {
          statement: [
            {
              effect: 'Allow',
              action: ['*'],
              resource: [`srn:project/${projectId}`],
            },
            {
              effect: 'Deny',
              action: ['actors:CreateActor'],
              condition: {
                StringNotEquals: { 'iam:CallerContext/product': 'devanity' },
              },
            },
          ],
        },
      });
    expect(policy.status).toBe(201);
    await as(adminToken)
      .put(`/api/v1/users/${user.body.id}/policies`)
      .send({ policy_ids: [policy.body.id] });
    const login = await loginAs('ctxworkdenied', 'ctxworkdeniedpass');
    const key = await as(login)
      .post('/api/v1/api-keys')
      .send({ name: 'ctxwork key', project_id: projectId });
    expect(key.status).toBe(201);
    deniedKey = key.body.key;

    const tool = await as(adminToken)
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: 'ctxwork-create-actor',
        type: 'builtin',
        actions: ['create-actor'],
      });
    expect(tool.status).toBe(201);
    const creating = {
      name: 'creating',
      on_enter: {
        dispatch: {
          kind: 'tool',
          tool_id: tool.body.id,
          operation_id: 'create-actor',
          input_mapping: { project_id: projectId, name: 'ctx actor' },
        },
        on_complete: [{ when: true, transition: 'to_done' }],
      },
    };
    const toDone = { name: 'to_done', from: ['creating'], to: 'done' };
    const workflow = await as(adminToken)
      .post('/api/v1/workflows')
      .send({
        project_id: projectId,
        name: 'ctxwork-create-actor',
        states: [
          { ...creating, initial: true },
          { name: 'done', terminal: true },
        ],
        transitions: [toDone],
      });
    expect(workflow.status).toBe(201);
    workflowId = workflow.body.id;
    const idle = await as(adminToken)
      .post('/api/v1/workflows')
      .send({
        project_id: projectId,
        name: 'ctxwork-idle-create-actor',
        states: [
          { name: 'idle', initial: true },
          creating,
          { name: 'done', terminal: true },
        ],
        transitions: [
          { name: 'start', from: ['idle'], to: 'creating' },
          toDone,
        ],
      });
    expect(idle.status).toBe(201);
    idleWorkflowId = idle.body.id;
  });

  const createTask = async (header?: string, workflow = workflowId) => {
    const request = as(deniedKey).post('/api/v1/tasks');
    if (header !== undefined) request.set(HEADER, header);
    const res = await request.send({
      project_id: projectId,
      workflow_id: workflow,
      title: 'create an actor',
      payload: {},
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const settled = (taskId: string) => {
    return pollGet({
      token: adminToken,
      path: `/api/v1/tasks/${taskId}`,
      select: (body) => {
        return body;
      },
      predicate: (task) => {
        return task.state === 'done' || task.automation_status === 'failed';
      },
    });
  };

  describe('a task dispatch', () => {
    test('passes a product-only Deny when the task was created with the header', async () => {
      const taskId = await createTask(await contextToken());
      const task = await settled(taskId);
      expect(task.state).toBe('done');
    });

    test('is refused when the task was created without it', async () => {
      const taskId = await createTask();
      const task = await settled(taskId);
      expect(task.state).toBe('creating');
      expect(task.automation_status).toBe('failed');
    });

    test('resumed with the header still runs without it', async () => {
      const taskId = await createTask(undefined, idleWorkflowId);
      const paused = await as(deniedKey).post(`/api/v1/tasks/${taskId}/pause`);
      expect(paused.status).toBe(200);
      const moved = await as(deniedKey)
        .post(`/api/v1/tasks/${taskId}/transitions`)
        .send({ transition: 'start' });
      expect(moved.status).toBe(200);
      await pollGet({
        token: adminToken,
        path: `/api/v1/tasks/${taskId}`,
        select: (body) => {
          return body;
        },
        predicate: (task) => {
          return task.automation_status === 'paused';
        },
      });
      const resumed = await as(deniedKey)
        .post(`/api/v1/tasks/${taskId}/resume`)
        .set(HEADER, await contextToken())
        .send({});
      expect(resumed.status).toBe(200);
      const task = await settled(taskId);
      expect(task.state).toBe('creating');
      expect(task.automation_status).toBe('failed');
    });
  });
});
