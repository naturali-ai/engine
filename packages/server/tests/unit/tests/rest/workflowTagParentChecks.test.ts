import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, loginAs } from '../../testClient';

/**
 * A create or a firing under a workflow is decided on the workflow's `tags`
 * as a check naming it by id is: a Deny on `iam:ResourceTag/<key>` of the
 * workflow refuses it, and leaves an untagged workflow's alone.
 */

const STATES = [{ name: 'todo', initial: true }, { name: 'done' }];
const TRANSITIONS = [{ name: 'finish', from: ['todo'], to: 'done' }];
const SECRET = { StringEquals: { 'iam:ResourceTag/secret': 'yes' } };

describe('a check under a tagged workflow', () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;
  let secretWorkflowId: string;
  let plainWorkflowId: string;
  let seq = 0;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };
  const tenant = () => {
    return authenticatedTestClient(userToken);
  };
  const unique = (label: string) => {
    seq += 1;
    return `wftagparent-${label}-${seq}`;
  };

  const createWorkflow = async (tags?: Record<string, string>) => {
    const res = await tenant()
      .post('/api/v1/workflows')
      .send({
        project_id: projectId,
        name: unique('flow'),
        states: STATES,
        transitions: TRANSITIONS,
        tags,
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const createPolicy = async (statement: unknown[]) => {
    const res = await admin()
      .post('/api/v1/policies')
      .send({ document: { statement } });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'wftagparent',
      policyActions: ['workflows:*', 'tasks:*', 'triggers:*'],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;
    secretWorkflowId = await createWorkflow({ secret: 'yes' });
    plainWorkflowId = await createWorkflow();
  });

  describe('POST /api/v1/tasks', () => {
    let deniedToken: string;

    beforeAll(async () => {
      const username = 'wftagparentdenied';
      const user = await admin()
        .post('/api/v1/users')
        .send({ username, password: `${username}pass` });
      expect(user.status).toBe(201);
      const policyId = await createPolicy([
        { effect: 'Allow', action: ['workflows:*', 'tasks:*'] },
        { effect: 'Deny', action: ['tasks:CreateTask'], condition: SECRET },
      ]);
      await admin()
        .put(`/api/v1/users/${user.body.id}/policies`)
        .send({ policy_ids: [policyId] });
      deniedToken = await loginAs(username, `${username}pass`);
    });

    const create = (workflowId: string) => {
      return authenticatedTestClient(deniedToken)
        .post('/api/v1/tasks')
        .send({ project_id: projectId, workflow_id: workflowId, title: 'x' });
    };

    test('a Deny on the workflow tag refuses the task', async () => {
      const res = await create(secretWorkflowId);

      expect(res.status).toBe(403);
      expect(res.body.error.meta.action).toBe('tasks:CreateTask');
    });

    test('an untagged workflow takes the task', async () => {
      const res = await create(plainWorkflowId);

      expect(res.status).toBe(201);
    });
  });

  describe('a trigger firing moving a task', () => {
    let policyIds: string[];

    beforeAll(async () => {
      policyIds = [
        await createPolicy([
          { effect: 'Allow', action: ['tasks:*'] },
          {
            effect: 'Deny',
            action: ['tasks:TransitionTask'],
            condition: SECRET,
          },
        ]),
      ];
    });

    const fireOn = async (workflowId: string) => {
      const url = unique('https://example.com/pr');
      const task = await tenant()
        .post('/api/v1/tasks')
        .send({
          project_id: projectId,
          workflow_id: workflowId,
          title: unique('task'),
          metadata: { implements: url },
        });
      expect(task.status).toBe(201);
      const trigger = await tenant()
        .post('/api/v1/triggers')
        .send({
          project_id: projectId,
          name: unique('trigger'),
          type: 'manual',
          target_type: 'workflow',
          target_id: workflowId,
          input: {
            transition: 'finish',
            from_state: 'todo',
            match: { 'metadata.implements': { var: 'data.url' } },
          },
          policy_ids: policyIds,
        });
      expect(trigger.status).toBe(201);
      const fired = await tenant()
        .post(`/api/v1/triggers/${trigger.body.id}/fire`)
        .send({ input: { data: { url } } });
      expect(fired.status).toBe(200);
      return {
        taskId: task.body.id as string,
        output: fired.body.result.output,
      };
    };

    test('a Deny on the workflow tag refuses the move', async () => {
      const { taskId, output } = await fireOn(secretWorkflowId);

      expect(output.moved).toEqual([]);
      expect(output.refused).toEqual([
        { task_id: taskId, code: 'FORBIDDEN', message: expect.any(String) },
      ]);
    });

    test('an untagged workflow’s task moves', async () => {
      const { taskId, output } = await fireOn(plainWorkflowId);

      expect(output.moved).toEqual([{ task_id: taskId, state: 'done' }]);
      expect(output.refused).toEqual([]);
    });
  });
});
