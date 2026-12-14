import { db } from 'src/db';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { captureEvents } from '../../fixtures/eventCapture';
import { authenticatedTestClient, testClient } from '../../testClient';

let userToken: string;
let readerToken: string;
let projectId: string;
let otherProjectId: string;
let workflowId: string;

const ROUTE = {
  type: 'choice',
  name: 'route',
  instructions: 'Which team owns this ticket?',
  choices: [
    { value: 'billing', description: 'Charges, refunds and invoices.' },
    { value: 'technical', description: 'Errors and outages.' },
  ],
};

const createTask = async (title = 'waits') => {
  const res = await authenticatedTestClient(userToken)
    .post('/api/v1/tasks')
    .send({ project_id: projectId, workflow_id: workflowId, title });
  expect(res.status).toBe(201);
  return res.body.id as string;
};

const askPerson = async (project = projectId) => {
  const res = await authenticatedTestClient(userToken)
    .post('/api/v1/decisions')
    .send({
      project_id: project,
      answerer: { type: 'person' },
      questions: [ROUTE],
      input: 'Refund my order.',
      expires_in: null,
    });
  expect(res.status).toBe(201);
  return res.body.id as string;
};

const addDecisionDependency = (
  taskId: string,
  body: Record<string, unknown>,
  token = userToken
) => {
  return authenticatedTestClient(token)
    .post(`/api/v1/tasks/${taskId}/dependencies`)
    .send(body);
};

const waitOn = async (taskId: string, decisionId: string) => {
  const res = await addDecisionDependency(taskId, {
    depends_on_decision_id: decisionId,
  });
  expect(res.status).toBe(201);
  return res;
};

const readiness = async (taskId: string) => {
  const res = await authenticatedTestClient(userToken).get(
    `/api/v1/tasks/${taskId}`
  );
  expect(res.status).toBe(200);
  return res.body.readiness as {
    blocked: boolean;
    blocked_by: Record<string, unknown>[];
    blocked_by_count: number;
    blocked_by_kinds: string[];
  };
};

const answer = (decisionId: string) => {
  return authenticatedTestClient(userToken)
    .post(`/api/v1/decisions/${decisionId}/answer`)
    .send({ answers: [{ name: 'route', choice: 'billing' }] });
};

/** The `tasks.unblocked` events for `taskId` that `action` causes. */
const unblockedDuring = (taskId: string, action: () => Promise<unknown>) => {
  return captureEvents({
    type: 'tasks.unblocked',
    where: (event) => {
      return event.resourceId === taskId;
    },
    action,
  });
};

beforeAll(async () => {
  const setup = await setupProjectWithUsers({
    prefix: 'taskdecisiondeps',
    policyActions: [
      'workflows:CreateWorkflow',
      'tasks:CreateTask',
      'tasks:GetTask',
      'tasks:ListTasks',
      'tasks:UpdateTaskDependencies',
      'deciders:CreateInlineDecision',
      'deciders:GetDecision',
      'deciders:AnswerDecision',
      'deciders:CancelDecision',
    ],
    createOtherProject: true,
  });
  userToken = setup.userToken;
  projectId = setup.projectId;
  otherProjectId = setup.otherProjectId as string;
  readerToken = await createScopedPrincipal({
    adminToken: setup.adminToken,
    projectId,
    username: 'taskdecisiondepsreader',
    actions: ['tasks:GetTask'],
  });
  const workflow = await authenticatedTestClient(userToken)
    .post('/api/v1/workflows')
    .send({
      project_id: projectId,
      name: 'decision board',
      states: [
        { name: 'todo', initial: true },
        { name: 'done', terminal: true },
      ],
      transitions: [{ name: 'finish', from: ['todo'], to: 'done' }],
    });
  expect(workflow.status).toBe(201);
  workflowId = workflow.body.id;
});

describe('POST /api/v1/tasks/:task_id/dependencies with depends_on_decision_id', () => {
  test('blocks the task on the decision, which readiness names', async () => {
    const decisionId = await askPerson();
    const taskId = await createTask();

    const res = await addDecisionDependency(taskId, {
      depends_on_decision_id: decisionId,
      kind: 'decision',
      note: 'needs a person',
    });

    expect(res.status).toBe(201);
    expect(res.body.task.id).toBe(taskId);
    expect(res.body.depends_on_task).toBeUndefined();
    expect(res.body.depends_on_decision).toEqual({
      id: decisionId,
      status: 'pending',
    });
    expect(res.body.kind).toBe('decision');
    expect(res.body.note).toBe('needs a person');
    expect(await readiness(taskId)).toEqual({
      blocked: true,
      blocked_by: [
        {
          kind: 'decision',
          decision_id: decisionId,
          status: 'pending',
          dependency_kind: 'decision',
        },
      ],
      blocked_by_count: 1,
      blocked_by_kinds: ['decision'],
      unblocks: 0,
      dependent_states: {},
    });
  });

  test('the same pair again answers 200 with the existing edge', async () => {
    const decisionId = await askPerson();
    const taskId = await createTask();
    await waitOn(taskId, decisionId);

    const res = await addDecisionDependency(taskId, {
      depends_on_decision_id: decisionId,
      kind: 'other',
    });

    expect(res.status).toBe(200);
    expect(res.body.kind).toBe('default');
  });

  test('GET /tasks?blocked=true lists a task a decision blocks', async () => {
    const decisionId = await askPerson();
    const taskId = await createTask();
    await waitOn(taskId, decisionId);

    const res = await authenticatedTestClient(userToken).get(
      `/api/v1/tasks?project_id=${projectId}&blocked=true&limit=100`
    );

    expect(res.status).toBe(200);
    expect(
      res.body.data.map((task: { id: string }) => {
        return task.id;
      })
    ).toContain(taskId);
  });

  test.each([
    ['neither end', {}],
    [
      'both ends',
      {
        depends_on_task_id: 'task_V1StGXR8Z5jdHi6B',
        depends_on_decision_id: 'x',
      },
    ],
  ])('%s is 400 VALIDATION_FAILED', async (_label, body) => {
    const taskId = await createTask();

    const res = await addDecisionDependency(taskId, body);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('a decision in another project is 400 TASK_DEPENDENCY_TARGET_NOT_FOUND', async () => {
    const decisionId = await askPerson(otherProjectId);
    const taskId = await createTask();

    const res = await addDecisionDependency(taskId, {
      depends_on_decision_id: decisionId,
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('TASK_DEPENDENCY_TARGET_NOT_FOUND');
  });

  test('a settled decision is 409 TASK_DEPENDENCY_DECISION_SETTLED', async () => {
    const decisionId = await askPerson();
    expect((await answer(decisionId)).status).toBe(200);
    const taskId = await createTask();

    const res = await addDecisionDependency(taskId, {
      depends_on_decision_id: decisionId,
    });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('TASK_DEPENDENCY_DECISION_SETTLED');
    expect((await readiness(taskId)).blocked).toBe(false);
  });

  test('401 without credentials', async () => {
    const taskId = await createTask();

    const res = await testClient
      .post(`/api/v1/tasks/${taskId}/dependencies`)
      .send({ depends_on_decision_id: 'dec_V1StGXR8Z5jdHi6B' });

    expect(res.status).toBe(401);
  });

  test('a reader without tasks:UpdateTaskDependencies is 403', async () => {
    const decisionId = await askPerson();
    const taskId = await createTask();

    const res = await addDecisionDependency(
      taskId,
      { depends_on_decision_id: decisionId },
      readerToken
    );

    expect(res.status).toBe(403);
    expect((await readiness(taskId)).blocked).toBe(false);
  });
});

describe('GET /api/v1/tasks/:task_id/dependencies', () => {
  test('lists a decision edge beside a task edge', async () => {
    const decisionId = await askPerson();
    const blocker = await createTask('blocker');
    const taskId = await createTask();
    await waitOn(taskId, decisionId);
    const taskEdge = await addDecisionDependency(taskId, {
      depends_on_task_id: blocker,
    });
    expect(taskEdge.status).toBe(201);

    const res = await authenticatedTestClient(readerToken).get(
      `/api/v1/tasks/${taskId}/dependencies`
    );

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data[0].depends_on_decision).toEqual({
      id: decisionId,
      status: 'pending',
    });
    expect(res.body.data[1].depends_on_task.id).toBe(blocker);
  });
});

describe('settling the decision frees the task', () => {
  test('an answer fires tasks.unblocked naming the decision', async () => {
    const decisionId = await askPerson();
    const taskId = await createTask();
    await waitOn(taskId, decisionId);

    const events = await unblockedDuring(taskId, async () => {
      expect((await answer(decisionId)).status).toBe(200);
    });

    expect(events).toHaveLength(1);
    expect(events[0].data.unblocked_by).toEqual({
      decision_id: decisionId,
      status: 'completed',
    });
    expect(await readiness(taskId)).toMatchObject({
      blocked: false,
      blocked_by: [],
    });
  });

  test('a cancel frees it', async () => {
    const decisionId = await askPerson();
    const taskId = await createTask();
    await waitOn(taskId, decisionId);

    const events = await unblockedDuring(taskId, async () => {
      const res = await authenticatedTestClient(userToken)
        .post(`/api/v1/decisions/${decisionId}/cancel`)
        .send({ reason: 'Nothing waits on it.' });
      expect(res.status).toBe(200);
    });

    expect(events).toHaveLength(1);
    expect(events[0].data.unblocked_by).toEqual({
      decision_id: decisionId,
      status: 'cancelled',
    });
    expect((await readiness(taskId)).blocked).toBe(false);
  });

  test('an expiry frees it', async () => {
    const decisionId = await askPerson();
    const taskId = await createTask();
    await waitOn(taskId, decisionId);
    await db.Decision.update(
      { expiresAt: new Date(Date.now() - 1000) },
      { where: { publicId: decisionId } }
    );

    const events = await unblockedDuring(taskId, async () => {
      const { sweepExpiredDecisions } =
        await import('src/lib/decisionsScheduler');
      await sweepExpiredDecisions({ now: new Date() });
    });

    expect(events).toHaveLength(1);
    expect(events[0].data.unblocked_by).toEqual({
      decision_id: decisionId,
      status: 'expired',
    });
  });

  test('a task still waiting on another dependency stays blocked', async () => {
    const first = await askPerson();
    const second = await askPerson();
    const taskId = await createTask();
    await waitOn(taskId, first);
    await waitOn(taskId, second);

    const events = await captureEvents({
      type: 'tasks.unblocked',
      where: (event) => {
        return event.resourceId === taskId;
      },
      action: async () => {
        expect((await answer(first)).status).toBe(200);
      },
      count: 0,
      settle: true,
    });

    expect(events).toEqual([]);
    expect(await readiness(taskId)).toMatchObject({
      blocked: true,
      blocked_by_count: 1,
    });
  });
});

describe('DELETE /api/v1/tasks/:task_id/dependencies/:depends_on_task_id with a decision id', () => {
  test('removes the decision edge and frees the task', async () => {
    const decisionId = await askPerson();
    const taskId = await createTask();
    await waitOn(taskId, decisionId);

    const events = await unblockedDuring(taskId, async () => {
      const res = await authenticatedTestClient(userToken).delete(
        `/api/v1/tasks/${taskId}/dependencies/${decisionId}`
      );
      expect(res.status).toBe(204);
    });

    expect(events).toHaveLength(1);
    expect(events[0].data.unblocked_by).toEqual({
      decision_id: decisionId,
      status: 'pending',
    });
    const list = await authenticatedTestClient(userToken).get(
      `/api/v1/tasks/${taskId}/dependencies`
    );
    expect(list.body.data).toEqual([]);
  });

  test('a reader without tasks:UpdateTaskDependencies is 403', async () => {
    const decisionId = await askPerson();
    const taskId = await createTask();
    await waitOn(taskId, decisionId);

    const res = await authenticatedTestClient(readerToken).delete(
      `/api/v1/tasks/${taskId}/dependencies/${decisionId}`
    );

    expect(res.status).toBe(403);
    expect((await readiness(taskId)).blocked).toBe(true);
  });
});
