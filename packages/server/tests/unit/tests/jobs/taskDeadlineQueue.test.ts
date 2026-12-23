import { db } from 'src/db';
import { taskDeadlineQueue } from 'src/lib/tasksDeadlines';
import { queueOverdueDeadlines } from 'src/lib/tasksUnqueuedWork';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { captureEvents } from '../../fixtures/eventCapture';
import { passDueDeadlines } from '../../fixtures/taskAutomations';
import { authenticatedTestClient } from '../../testClient';

const HOUR_MS = 3_600_000;

let userToken: string;
let projectId: string;
let workflowId: string;

const inHours = (hours: number) => {
  return new Date(Date.now() + hours * HOUR_MS);
};

beforeAll(async () => {
  const setup = await setupProjectWithUsers({
    prefix: 'deadlines',
    policyActions: ['workflows:*', 'tasks:*'],
    createNoPermUser: false,
  });
  userToken = setup.userToken;
  projectId = setup.projectId;
  const workflow = await authenticatedTestClient(userToken)
    .post('/api/v1/workflows')
    .send({
      project_id: projectId,
      name: 'deadlines',
      states: [
        { name: 'waiting', initial: true, stalled_after: 3600 },
        { name: 'slow', stalled_after: 36_000 },
        { name: 'done', terminal: true },
      ],
      transitions: [
        { name: 'slow_down', from: ['waiting'], to: 'slow' },
        { name: 'finish', from: ['waiting', 'slow'], to: 'done' },
      ],
    });
  expect(workflow.status).toBe(201);
  workflowId = workflow.body.id;
});

const createTask = async () => {
  const res = await authenticatedTestClient(userToken)
    .post('/api/v1/tasks')
    .send({ project_id: projectId, workflow_id: workflowId, title: 't' });
  expect(res.status).toBe(201);
  const row = await db.Task.findOne({
    where: { publicId: res.body.id },
    rejectOnEmpty: true,
  });
  return { id: res.body.id as string, row };
};

const holdUntil = async (taskId: string, until: Date | null) => {
  const res = await authenticatedTestClient(userToken)
    .put(`/api/v1/tasks/${taskId}/hold`)
    .send({ hold_until: until?.toISOString() ?? null });
  expect(res.status).toBe(200);
};

const items = (row: InstanceType<typeof db.Task>, kind: 'stall' | 'hold') => {
  return db.QueueItem.findAll({
    where: { queue: taskDeadlineQueue.name, groupKey: `${row.id}:${kind}` },
  });
};

/** The item of a deadline the task no longer has. */
const addEarlierItem = async (
  row: InstanceType<typeof db.Task>,
  kind: 'stall' | 'hold'
) => {
  const at = new Date(Date.now() - 1000);
  await db.QueueItem.create({
    queue: taskDeadlineQueue.name,
    groupKey: `${row.id}:${kind}`,
    payload: { kind, taskId: row.id, at: at.toISOString() },
    availableAt: at,
  });
};

const eventsDuring = (args: {
  type: string;
  taskId: string;
  count: number;
  action: () => Promise<unknown>;
}) => {
  return captureEvents({
    type: args.type,
    where: (event) => {
      return event.resourceId === args.taskId;
    },
    action: args.action,
    count: args.count,
    settle: true,
  });
};

test('a move replaces the stall deadline of the state it leaves', async () => {
  const { id, row } = await createTask();
  expect(await items(row, 'stall')).toHaveLength(1);

  await authenticatedTestClient(userToken)
    .post(`/api/v1/tasks/${id}/transitions`)
    .send({ transition: 'slow_down' });
  await row.reload();
  const [item, ...others] = await items(row, 'stall');
  expect(others).toHaveLength(0);
  expect(item!.availableAt).toEqual(row.stallDeadlineAt);

  const early = await eventsDuring({
    type: 'tasks.stalled',
    taskId: id,
    count: 0,
    action: () => {
      return passDueDeadlines({ now: inHours(2) });
    },
  });
  expect(early).toHaveLength(0);
});

test('closing the task leaves it no deadline', async () => {
  const { id, row } = await createTask();
  await holdUntil(id, inHours(1));
  await authenticatedTestClient(userToken)
    .post(`/api/v1/tasks/${id}/transitions`)
    .send({ transition: 'finish' });
  expect(await items(row, 'stall')).toHaveLength(0);
  expect(await items(row, 'hold')).toHaveLength(0);
});

test('a hold set again replaces its deadline, and one cleared drops it', async () => {
  const { id, row } = await createTask();
  await holdUntil(id, inHours(1));
  await holdUntil(id, inHours(5));
  const held = await items(row, 'hold');
  await row.reload();
  expect(held).toHaveLength(1);
  expect(held[0]!.availableAt).toEqual(row.holdUntil);
  await holdUntil(id, null);
  expect(await items(row, 'hold')).toHaveLength(0);
});

test.each([
  { kind: 'stall', type: 'tasks.stalled' },
  { kind: 'hold', type: 'tasks.hold_cleared' },
] as const)(
  'an item naming a $kind deadline that changed does nothing',
  async ({ kind, type }) => {
    const { id, row } = await createTask();
    await holdUntil(id, inHours(5));
    await addEarlierItem(row, kind);
    const events = await eventsDuring({
      type,
      taskId: id,
      count: 0,
      action: () => {
        return passDueDeadlines({ now: new Date() });
      },
    });
    expect(events).toHaveLength(0);
    await row.reload();
    expect(row.holdUntil).not.toBeNull();
    expect(row.stallDeadlineAt).not.toBeNull();
  }
);

test('an overdue deadline with no item is queued and passes once', async () => {
  const { id, row } = await createTask();
  await db.QueueItem.destroy({ where: { groupKey: `${row.id}:stall` } });
  await row.update({ stallDeadlineAt: new Date(Date.now() - 60_000) });

  const events = await eventsDuring({
    type: 'tasks.stalled',
    taskId: id,
    count: 1,
    action: async () => {
      expect(await queueOverdueDeadlines()).toBe(1);
      await passDueDeadlines({ now: new Date() });
      expect(await queueOverdueDeadlines()).toBe(0);
    },
  });
  expect(events).toHaveLength(1);
});
