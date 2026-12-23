import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

const STATES = [{ name: 'todo', initial: true }, { name: 'done' }];
const TRANSITIONS = [{ name: 'finish', from: ['todo'], to: 'done' }];

/**
 * Task `tags`: the tag sub-resource, the `?tags=` list filter, and
 * `iam:ResourceTag/<key>` on a task's checks and listings, its workflow's
 * bag included.
 */
describe('task tags', () => {
  let adminToken: string;
  let userToken: string;
  let noPermToken: string;
  let readOnlyToken: string;
  let projectId: string;
  let workflowId: string;
  let taskId: string;
  let seq = 0;

  const tenant = () => {
    return authenticatedTestClient(userToken);
  };

  const createWorkflow = async (tags?: Record<string, string>) => {
    seq += 1;
    const res = await tenant()
      .post('/api/v1/workflows')
      .send({
        project_id: projectId,
        name: `tasktags-flow-${seq}`,
        states: STATES,
        transitions: TRANSITIONS,
        tags,
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const createTask = async (args: {
    workflowId: string;
    tags?: Record<string, string>;
  }) => {
    const res = await tenant().post('/api/v1/tasks').send({
      project_id: projectId,
      workflow_id: args.workflowId,
      title: 'tagged',
      tags: args.tags,
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const listedIds = async (args: { token: string; query: string }) => {
    const res = await authenticatedTestClient(args.token).get(
      `/api/v1/tasks?${args.query}`
    );
    expect(res.status).toBe(200);
    return (res.body.data as { id: string }[]).map((task) => {
      return task.id;
    });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'tasktags',
      policyActions: ['workflows:*', 'tasks:*'],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    noPermToken = setup.noPermToken!;
    projectId = setup.projectId;
    readOnlyToken = await createScopedPrincipal({
      adminToken,
      projectId,
      username: 'tasktagsreader',
      actions: ['tasks:GetTask', 'tasks:ListTasks'],
    });
    workflowId = await createWorkflow();
    taskId = await createTask({ workflowId });
  });

  describe('the tag sub-resource', () => {
    test('PUT replaces the bag and GET reads it back', async () => {
      await tenant()
        .put(`/api/v1/tasks/${taskId}/tags`)
        .send({ initial: 'value' });
      const replaced = await tenant()
        .put(`/api/v1/tasks/${taskId}/tags`)
        .send({ team: 'ops' });

      expect(replaced.status).toBe(200);
      expect(replaced.body).toEqual({ team: 'ops' });
      const read = await tenant().get(`/api/v1/tasks/${taskId}/tags`);
      expect(read.status).toBe(200);
      expect(read.body).toEqual({ team: 'ops' });
    });

    test('PATCH merges a tag the task reads back', async () => {
      await tenant().put(`/api/v1/tasks/${taskId}/tags`).send({ team: 'ops' });
      const merged = await tenant()
        .patch(`/api/v1/tasks/${taskId}/tags`)
        .send({ tier: 'gold' });

      expect(merged.status).toBe(200);
      expect(merged.body).toEqual({ team: 'ops', tier: 'gold' });
      const task = await tenant().get(`/api/v1/tasks/${taskId}`);
      expect(task.body.tags).toEqual({ team: 'ops', tier: 'gold' });
    });

    test.each(['get', 'put', 'patch'] as const)(
      '%s without credentials is 401',
      async (method) => {
        const res = await testClient[method](
          `/api/v1/tasks/${taskId}/tags`
        ).send({ a: 'b' });
        expect(res.status).toBe(401);
      }
    );

    test('a caller who may read but not update the task is 403 on a write', async () => {
      const read = await authenticatedTestClient(readOnlyToken).get(
        `/api/v1/tasks/${taskId}/tags`
      );
      expect(read.status).toBe(200);

      const res = await authenticatedTestClient(readOnlyToken)
        .put(`/api/v1/tasks/${taskId}/tags`)
        .send({ team: 'ops' });
      expect(res.status).toBe(403);
    });

    test('a caller reaching nothing in the project is 404', async () => {
      const res = await authenticatedTestClient(noPermToken).get(
        `/api/v1/tasks/${taskId}/tags`
      );
      expect(res.status).toBe(404);
    });

    test('an unknown task is 404', async () => {
      const res = await tenant().get('/api/v1/tasks/task_nonexistent/tags');
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('TASK_NOT_FOUND');
    });

    test.each([
      { name: 'a non-string value', body: { team: 42 } },
      { name: 'an array body', body: ['a', 'b'] },
    ])('$name is 400', async ({ body }) => {
      const res = await tenant().put(`/api/v1/tasks/${taskId}/tags`).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('system-tags is the operator credential only', async () => {
      const refused = await tenant()
        .put(`/api/v1/tasks/${taskId}/system-tags`)
        .send({ platform_team: 'ops' });
      expect(refused.status).toBe(403);
    });
  });

  describe('?tags=', () => {
    test('narrows the list to the tagged tasks', async () => {
      const flow = await createWorkflow();
      const tagged = await createTask({
        workflowId: flow,
        tags: { team: 'ops' },
      });
      await createTask({ workflowId: flow, tags: { team: 'sales' } });
      await createTask({ workflowId: flow });

      expect(
        await listedIds({
          token: userToken,
          query: `workflow_id=${flow}&tags=team:ops`,
        })
      ).toEqual([tagged]);
    });

    test('a pair without a colon is 400', async () => {
      const res = await tenant().get('/api/v1/tasks?tags=team');
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('iam:ResourceTag', () => {
    let deniedToken: string;

    beforeAll(async () => {
      const username = 'tasktagsdenied';
      const created = await authenticatedTestClient(adminToken)
        .post('/api/v1/users')
        .send({ username, password: `${username}pass` });
      const policy = await authenticatedTestClient(adminToken)
        .post('/api/v1/policies')
        .send({
          document: {
            statement: [
              { effect: 'Allow', action: ['workflows:*', 'tasks:*'] },
              {
                effect: 'Deny',
                action: ['tasks:GetTask', 'tasks:ListTasks'],
                condition: {
                  StringEquals: { 'iam:ResourceTag/secret': 'yes' },
                },
              },
            ],
          },
        });
      expect(policy.status).toBe(201);
      await authenticatedTestClient(adminToken)
        .put(`/api/v1/users/${created.body.id}/policies`)
        .send({ policy_ids: [policy.body.id] });
      deniedToken = await loginAs(username, `${username}pass`);
    });

    test('a Deny on the task tag refuses it on get and on list', async () => {
      const flow = await createWorkflow();
      const hidden = await createTask({
        workflowId: flow,
        tags: { secret: 'yes' },
      });
      const shown = await createTask({ workflowId: flow });

      const get = await authenticatedTestClient(deniedToken).get(
        `/api/v1/tasks/${hidden}`
      );
      expect(get.status).toBe(403);
      expect(
        await listedIds({ token: deniedToken, query: `workflow_id=${flow}` })
      ).toEqual([shown]);
    });

    test("a Deny on the workflow's tag refuses its tasks on get and on list", async () => {
      const flow = await createWorkflow({ secret: 'yes' });
      const task = await createTask({ workflowId: flow });

      const get = await authenticatedTestClient(deniedToken).get(
        `/api/v1/tasks/${task}`
      );
      expect(get.status).toBe(403);
      expect(
        await listedIds({ token: deniedToken, query: `workflow_id=${flow}` })
      ).toEqual([]);
      expect(await listedIds({ token: deniedToken, query: '' })).not.toContain(
        task
      );
    });
  });
});
