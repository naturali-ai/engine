import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { db } from 'src/db';
import { DomainError } from 'src/errors';
import { wakeDueRuns } from 'src/lib/orchestrationScheduler';
import { drainQueue } from 'src/lib/queue';
import * as tasksAutomationModule from 'src/lib/tasksAutomation';
import {
  type DispatchPayload,
  taskDispatchQueue,
  taskRunWaitQueue,
} from 'src/lib/tasksQueue';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { captureEvents } from '../../fixtures/eventCapture';
import { secretSentinel } from '../../fixtures/secretSentinel';
import {
  flushTaskAutomations,
  taskDispatchItems,
} from '../../fixtures/taskAutomations';
import { mockCreateGeneration } from '../../setupTestsAfterEnv';
import { authenticatedTestClient } from '../../testClient';

/** What the queue does with a task's dispatches when no request drives them. */

const HOUR_MS = 3_600_000;

const RUN_ID = 'orch_run_taskAutomationQueue01';

type TaskBody = {
  id: string;
  state: string;
  automation_status: string | null;
  active_dispatch: Record<string, unknown> | null;
  last_result: unknown;
};

type HistoryRow = {
  transition: string | null;
  generation_id: string | null;
  orchestration_run_id: string | null;
  principal_type: string;
  tool_id: string | null;
};

const completedGeneration = (id: string) => {
  return {
    id,
    traceId: 'trc_queue',
    status: 'completed' as const,
    output: { model: 'm', content: 'ok', finishReason: 'stop' },
  };
};

let userToken: string;
let adminToken: string;
let projectId: string;
let agentId: string;
let toolId: string;
let quickOrchestrationId: string;
let sleepingOrchestrationId: string;
let toolServer: http.Server;
let toolCalls: Array<string | undefined> = [];

const api = () => {
  return authenticatedTestClient(userToken);
};

const post = async (path: string, body: object) => {
  const res = await api().post(`/api/v1/${path}`).send(body);
  expect([200, 201]).toContain(res.status);
  return res.body as { id: string };
};

beforeAll(async () => {
  const setup = await setupProjectWithUsers({
    prefix: 'taskqueue',
    policyActions: ['*'],
    createNoPermUser: false,
  });
  userToken = setup.userToken;
  adminToken = setup.adminToken;
  projectId = setup.projectId;

  toolServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const key = req.headers['idempotency-key'];
      toolCalls.push(typeof key === 'string' ? key : undefined);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => {
    toolServer.listen(0, '127.0.0.1', resolve);
  });
  const { port } = toolServer.address() as AddressInfo;

  const provider = await post('ai-providers', {
    project_id: projectId,
    name: 'queue provider',
    provider: 'ollama',
    default_model: 'llama3.2',
  });
  agentId = (
    await post('agents', {
      project_id: projectId,
      ai_provider_id: provider.id,
    })
  ).id;
  toolId = (
    await post('tools', {
      project_id: projectId,
      name: 'charge',
      type: 'http',
      execute: { url: `http://127.0.0.1:${port}/charge`, method: 'POST' },
    })
  ).id;
  quickOrchestrationId = (
    await post('orchestrations', {
      project_id: projectId,
      name: 'quick',
      nodes: [{ id: 'start', type: 'transform', expression: { var: '' } }],
      edges: [],
    })
  ).id;
  sleepingOrchestrationId = (
    await post('orchestrations', {
      project_id: projectId,
      name: 'sleeping',
      nodes: [{ id: 'wait', type: 'delay', duration: '1h' }],
      edges: [],
    })
  ).id;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    toolServer.close(() => {
      resolve();
    });
  });
});

beforeEach(() => {
  toolCalls = [];
  mockCreateGeneration.mockReset();
});

afterEach(async () => {
  await flushTaskAutomations();
  // A backoff left waiting would come due in a later test's advanced clock.
  await db.QueueItem.destroy({ where: { queue: taskDispatchQueue.name } });
});

/** A task in `idle` of a workflow whose `working` state enters with `onEnter`. */
const idleTask = async (onEnter: object): Promise<string> => {
  const workflow = await post('workflows', {
    project_id: projectId,
    name: `queue-${Math.random().toString(36).slice(2)}`,
    states: [
      { name: 'idle', initial: true, kind: 'human' },
      {
        name: 'working',
        on_enter: {
          on_complete: [{ when: true, transition: 'finish' }],
          on_failure: 'fail',
          ...onEnter,
        },
      },
      { name: 'done', terminal: true },
      { name: 'failed', terminal: true },
    ],
    transitions: [
      { name: 'work', from: ['idle'], to: 'working' },
      { name: 'finish', from: ['working'], to: 'done' },
      { name: 'fail', from: ['working'], to: 'failed' },
      {
        name: 'gated',
        from: ['working'],
        to: 'done',
        requires_approval: true,
      },
    ],
  });
  const task = await post('tasks', {
    project_id: projectId,
    workflow_id: workflow.id,
    title: 'queued',
    payload: { topic: 'first' },
  });
  return task.id;
};

const move = async (
  taskId: string,
  transition: string,
  toolContext?: Record<string, string>
) => {
  await post(`tasks/${taskId}/transitions`, {
    transition,
    ...(toolContext ? { tool_context: toolContext } : {}),
  });
};

/** A task whose `working` state was entered and driven as far as it goes. */
const workingTask = async (onEnter: object): Promise<string> => {
  const taskId = await idleTask(onEnter);
  await move(taskId, 'work');
  await flushTaskAutomations();
  return taskId;
};

const readTask = async (taskId: string): Promise<TaskBody> => {
  return (await api().get(`/api/v1/tasks/${taskId}`)).body;
};

const movesOf = async (
  taskId: string,
  transition: string
): Promise<HistoryRow[]> => {
  const res = await api().get(`/api/v1/tasks/${taskId}/history`);
  return (res.body.data as HistoryRow[]).filter((row) => {
    return row.transition === transition;
  });
};

const taskRow = (taskId: string) => {
  return db.Task.findOne({
    where: { publicId: taskId },
    rejectOnEmpty: true,
  });
};

/**
 * The task as a worker that stopped mid-dispatch leaves it: in `working`, the
 * dispatch as `activeDispatch` says, and its item claimed under a lapsed lease.
 */
const interruptedTask = async (args: {
  onEnter: object;
  activeDispatch: Record<string, unknown> | null;
  automationStatus: string | null;
  payload?: Partial<DispatchPayload>;
}): Promise<{ taskId: string; token: number }> => {
  const taskId = await idleTask(args.onEnter);
  const task = await taskRow(taskId);
  const enteredStateAt = new Date(Date.now() - 1000);
  const token = enteredStateAt.getTime();
  await task.update({
    state: 'working',
    enteredStateAt,
    automationStatus: args.automationStatus,
    activeDispatch: args.activeDispatch,
  });
  await db.QueueItem.create({
    queue: taskDispatchQueue.name,
    groupKey: String(task.id),
    payload: {
      taskId,
      stateName: 'working',
      token,
      attempt: 1,
      runId: RUN_ID,
      causationChain: [],
      ...args.payload,
    },
    attempts: 1,
    claimedAt: new Date(Date.now() - 2000),
    leaseExpiresAt: new Date(Date.now() - 1000),
  });
  return { taskId, token };
};

const agentDown = () => {
  return new DomainError('AI_PROVIDER_ERROR', 'down', {
    generation_id: 'gen_down',
  });
};

const drainAt = (ms: number) => {
  return drainQueue({
    queue: taskDispatchQueue,
    now: new Date(Date.now() + ms),
  });
};

describe('a retry backoff', () => {
  const backingOff = {
    retry: { max_attempts: 2, backoff_seconds: 1800 },
  };

  test('waits on the queue, and any worker makes the next attempt when it is due', async () => {
    mockCreateGeneration.mockRejectedValueOnce(agentDown());
    const taskId = await workingTask({
      dispatch: {
        kind: 'agent',
        agent_id: agentId,
        input_mapping: { prompt: { var: 'task.payload.topic' } },
      },
      ...backingOff,
    });

    const waiting = await readTask(taskId);
    expect(waiting.automation_status).toBe('running');
    expect(waiting.active_dispatch).toMatchObject({
      status: 'failed',
      attempt: 1,
    });
    const [item] = await taskDispatchItems(taskId);
    const waitMs = item!.availableAt.getTime() - Date.now();
    expect(waitMs).toBeGreaterThan(1_700_000);
    expect(waitMs).toBeLessThanOrEqual(1_800_000);

    await api()
      .patch(`/api/v1/tasks/${taskId}`)
      .send({ payload: { topic: 'second' } });
    mockCreateGeneration.mockResolvedValueOnce(completedGeneration('gen_two'));
    await drainAt(HOUR_MS);

    expect((await readTask(taskId)).state).toBe('done');
    expect(await movesOf(taskId, 'finish')).toMatchObject([
      { generation_id: 'gen_two' },
    ]);
    // The retry runs with the input the visit began with.
    expect(
      mockCreateGeneration.mock.calls.map(([call]) => {
        return call.messages;
      })
    ).toEqual([
      [{ role: 'user', content: 'first' }],
      [{ role: 'user', content: 'first' }],
    ]);
  });

  test('is dropped when the task moves on', async () => {
    mockCreateGeneration.mockRejectedValueOnce(agentDown());
    const taskId = await workingTask({
      dispatch: { kind: 'agent', agent_id: agentId },
      ...backingOff,
    });
    expect(await taskDispatchItems(taskId)).toHaveLength(1);

    await move(taskId, 'finish');
    expect(await taskDispatchItems(taskId)).toHaveLength(0);
    await drainAt(HOUR_MS);
    expect(mockCreateGeneration).toHaveBeenCalledTimes(1);
  });

  test('is dropped by a pause, and the resume starts the dispatch over', async () => {
    mockCreateGeneration.mockRejectedValueOnce(agentDown());
    const taskId = await workingTask({
      dispatch: { kind: 'agent', agent_id: agentId },
      ...backingOff,
    });

    await post(`tasks/${taskId}/pause`, {});
    const paused = await readTask(taskId);
    expect(paused.automation_status).toBe('paused');
    expect(paused.active_dispatch).toBeNull();
    expect(await taskDispatchItems(taskId)).toHaveLength(0);

    mockCreateGeneration.mockRejectedValueOnce(agentDown());
    await post(`tasks/${taskId}/resume`, {});
    await flushTaskAutomations();
    expect((await readTask(taskId)).active_dispatch).toMatchObject({
      status: 'failed',
      attempt: 1,
    });
    expect(mockCreateGeneration).toHaveBeenCalledTimes(2);
  });

  test('a pause that lands while the attempt runs suppresses the next one', async () => {
    let taskId = '';
    mockCreateGeneration.mockImplementationOnce(async () => {
      await post(`tasks/${taskId}/pause`, {});
      throw agentDown();
    });
    taskId = await idleTask({
      dispatch: { kind: 'agent', agent_id: agentId },
      ...backingOff,
    });
    await move(taskId, 'work');
    await flushTaskAutomations();

    expect((await readTask(taskId)).automation_status).toBe('paused');
    expect(await taskDispatchItems(taskId)).toHaveLength(0);
    expect(mockCreateGeneration).toHaveBeenCalledTimes(1);
  });

  test('carries the event triggers behind the work to the next attempt', async () => {
    mockCreateGeneration.mockRejectedValueOnce(agentDown());
    const taskId = await workingTask({
      dispatch: { kind: 'agent', agent_id: agentId },
      ...backingOff,
    });
    const [item] = await taskDispatchItems(taskId);
    await item!.update({
      payload: { ...item!.payload, causationChain: ['trg_behind'] },
    });
    mockCreateGeneration.mockResolvedValueOnce(completedGeneration('gen_two'));

    const [event] = await captureEvents({
      type: 'tasks.closed',
      where: (e) => {
        return e.resourceId === taskId;
      },
      action: () => {
        return drainAt(HOUR_MS);
      },
    });
    expect(event!.causationChain).toEqual(['trg_behind']);
  });
});

describe('a dispatched run', () => {
  const dispatchOf = (orchestrationId: string) => {
    return {
      dispatch: { kind: 'orchestration', orchestration_id: orchestrationId },
    };
  };

  const runOf = async (taskId: string) => {
    const dispatch = (await readTask(taskId)).active_dispatch;
    return db.OrchestrationRun.findOne({
      where: { publicId: String(dispatch?.id) },
      rejectOnEmpty: true,
    });
  };

  const waitsFor = (runDbId: number) => {
    return db.QueueItem.count({
      where: { queue: taskRunWaitQueue.name, groupKey: String(runDbId) },
    });
  };

  const runsOf = (orchestrationId: string) => {
    return db.OrchestrationRun.count({
      include: [
        {
          model: db.Orchestration,
          as: 'orchestration',
          where: { publicId: orchestrationId },
        },
      ],
    });
  };

  test('routes its task once when it settles, with nothing waiting in between', async () => {
    const taskId = await workingTask(dispatchOf(sleepingOrchestrationId));
    const run = await runOf(taskId);
    expect(run.status).toBe('sleeping');
    expect((await readTask(taskId)).automation_status).toBe('running');
    expect(await taskDispatchItems(taskId)).toHaveLength(0);
    expect(await waitsFor(run.id as number)).toBe(1);

    await wakeDueRuns({ now: new Date(Date.now() + 2 * HOUR_MS) });
    const events = await captureEvents({
      type: 'tasks.transitioned',
      where: (e) => {
        return e.resourceId === taskId;
      },
      action: flushTaskAutomations,
      settle: true,
    });

    expect(events).toHaveLength(1);
    expect((await readTask(taskId)).state).toBe('done');
    expect(await movesOf(taskId, 'finish')).toMatchObject([
      { orchestration_run_id: run.publicId },
    ]);
    expect(await waitsFor(run.id as number)).toBe(0);
  });

  test('cancelled while its task waits, fires on_failure', async () => {
    const taskId = await workingTask(dispatchOf(sleepingOrchestrationId));
    const run = await runOf(taskId);
    await post(`orchestration-runs/${run.publicId}/cancel`, {});
    await flushTaskAutomations();
    expect(await movesOf(taskId, 'fail')).toMatchObject([
      { orchestration_run_id: run.publicId },
    ]);
  });

  test('deleted while its task waits, fires on_failure', async () => {
    const orchestration = await post('orchestrations', {
      project_id: projectId,
      name: 'short lived',
      nodes: [{ id: 'wait', type: 'delay', duration: '1h' }],
      edges: [],
    });
    const taskId = await workingTask(dispatchOf(orchestration.id));
    const res = await api().delete(
      `/api/v1/orchestrations/${orchestration.id}`
    );
    expect(res.status).toBe(204);
    await flushTaskAutomations();
    expect((await readTask(taskId)).state).toBe('failed');
  });

  test('parked on an operator pause, then cancelled, is not retried', async () => {
    const before = await runsOf(sleepingOrchestrationId);
    const taskId = await workingTask({
      ...dispatchOf(sleepingOrchestrationId),
      retry: { max_attempts: 3 },
    });
    const run = await runOf(taskId);
    await post(`orchestration-runs/${run.publicId}/pause`, {});
    await flushTaskAutomations();
    await post(`orchestration-runs/${run.publicId}/cancel`, {});
    await flushTaskAutomations();

    expect((await readTask(taskId)).state).toBe('failed');
    expect(await runsOf(sleepingOrchestrationId)).toBe(before + 1);
  });

  test('fires on_failure once the deliveries of its wait run out', async () => {
    const taskId = await workingTask(dispatchOf(sleepingOrchestrationId));
    const run = await runOf(taskId);
    const spy = jest
      .spyOn(tasksAutomationModule, 'settleRunWait')
      .mockRejectedValue(new Error('database gone'));
    try {
      await post(`orchestration-runs/${run.publicId}/cancel`, {});
      await flushTaskAutomations();
      for (let hour = 1; hour < taskRunWaitQueue.attempts; hour += 1) {
        await drainQueue({
          queue: taskRunWaitQueue,
          now: new Date(Date.now() + hour * HOUR_MS),
        });
      }
    } finally {
      spy.mockRestore();
    }
    expect((await readTask(taskId)).state).toBe('failed');
    expect(await movesOf(taskId, 'fail')).toMatchObject([
      { orchestration_run_id: run.publicId },
    ]);
  });

  test('failed with a retry left, is started again', async () => {
    const before = await runsOf(sleepingOrchestrationId);
    const taskId = await workingTask({
      ...dispatchOf(sleepingOrchestrationId),
      retry: { max_attempts: 2 },
    });
    await post(
      `orchestration-runs/${(await runOf(taskId)).publicId}/cancel`,
      {}
    );
    await flushTaskAutomations();

    expect((await readTask(taskId)).active_dispatch).toMatchObject({
      status: 'running',
      attempt: 2,
    });
    expect(await runsOf(sleepingOrchestrationId)).toBe(before + 2);
  });

  test('is found again, not started twice, by a redelivery of its dispatch', async () => {
    const before = await runsOf(quickOrchestrationId);
    const { taskId } = await interruptedTask({
      onEnter: dispatchOf(quickOrchestrationId),
      automationStatus: 'running',
      activeDispatch: {
        kind: 'orchestration_run',
        id: null,
        status: 'running',
      },
    });
    const orchestration = await db.Orchestration.findOne({
      where: { publicId: quickOrchestrationId },
      rejectOnEmpty: true,
    });
    const task = await taskRow(taskId);
    // Created by the worker that stopped before it queued or recorded it.
    await db.OrchestrationRun.create({
      publicId: RUN_ID,
      orchestrationId: orchestration.id as number,
      orchestrationVersion: orchestration.version,
      projectId: task.projectId,
      status: 'queued',
      state: {},
      activeNodes: [],
      artifacts: {},
      authority: task.authority,
      startedAt: new Date(),
    });

    await flushTaskAutomations();

    expect(await movesOf(taskId, 'finish')).toMatchObject([
      { orchestration_run_id: RUN_ID },
    ]);
    expect(await runsOf(quickOrchestrationId)).toBe(before + 1);
  });
});

describe('a dispatch whose worker stopped', () => {
  test('before it began, is made once', async () => {
    mockCreateGeneration.mockResolvedValue(completedGeneration('gen_once'));
    const { taskId } = await interruptedTask({
      onEnter: { dispatch: { kind: 'agent', agent_id: agentId } },
      automationStatus: null,
      activeDispatch: null,
    });
    await flushTaskAutomations();
    expect((await readTask(taskId)).state).toBe('done');
    expect(mockCreateGeneration).toHaveBeenCalledTimes(1);
  });

  test('during a generation, spends an attempt: the declared retry makes the next', async () => {
    mockCreateGeneration.mockResolvedValue(completedGeneration('gen_next'));
    const { taskId } = await interruptedTask({
      onEnter: {
        dispatch: { kind: 'agent', agent_id: agentId },
        retry: { max_attempts: 2 },
      },
      automationStatus: 'running',
      activeDispatch: {
        kind: 'generation',
        id: 'gen_lost',
        status: 'running',
        attempt: 1,
      },
    });
    const [event] = await captureEvents({
      type: 'tasks.automation_retrying',
      where: (e) => {
        return e.resourceId === taskId;
      },
      action: flushTaskAutomations,
    });
    expect(event!.data).toMatchObject({
      attempt: 1,
      generation_id: 'gen_lost',
      error: { code: 'GENERATION_INTERRUPTED' },
    });
    expect(mockCreateGeneration).toHaveBeenCalledTimes(1);
    expect(await movesOf(taskId, 'finish')).toMatchObject([
      { generation_id: 'gen_next' },
    ]);
  });

  test('during a generation of a state with no retry, fails it and generates nothing again', async () => {
    const { taskId } = await interruptedTask({
      onEnter: { dispatch: { kind: 'agent', agent_id: agentId } },
      automationStatus: 'running',
      activeDispatch: {
        kind: 'generation',
        id: 'gen_lost',
        status: 'running',
      },
    });
    await flushTaskAutomations();
    expect(mockCreateGeneration).not.toHaveBeenCalled();
    expect(await movesOf(taskId, 'fail')).toMatchObject([
      { generation_id: 'gen_lost' },
    ]);
  });

  test('during a tool call, leaves the call alone until its target can no longer answer', async () => {
    const startedAt = new Date();
    const { taskId } = await interruptedTask({
      onEnter: { dispatch: { kind: 'tool', tool_id: toolId } },
      automationStatus: 'running',
      activeDispatch: {
        kind: 'tool_call',
        id: null,
        status: 'running',
        started_at: startedAt.toISOString(),
      },
    });
    await flushTaskAutomations();
    expect(toolCalls).toHaveLength(0);
    const [item] = await taskDispatchItems(taskId);
    // The default call timeout and grace.
    expect(item!.availableAt.getTime()).toBe(startedAt.getTime() + 360_000);
  });

  test.each([
    { mode: 'redeliver', calls: 1, state: 'done', status: null },
    { mode: 'unknown', calls: 0, state: 'working', status: 'unknown' },
  ])(
    'during a tool call long over, settles it by on_interrupted $mode',
    async ({ mode, calls, state, status }) => {
      const { taskId, token } = await interruptedTask({
        onEnter: {
          dispatch: { kind: 'tool', tool_id: toolId, on_interrupted: mode },
        },
        automationStatus: 'running',
        activeDispatch: {
          kind: 'tool_call',
          id: null,
          status: 'running',
          started_at: new Date(Date.now() - 400_000).toISOString(),
        },
      });
      await flushTaskAutomations();
      const task = await readTask(taskId);
      expect(task.state).toBe(state);
      expect(task.automation_status).toBe(status);
      expect(toolCalls).toEqual(
        Array.from({ length: calls }, () => {
          return `${taskId}:${token}:1`;
        })
      );
    }
  );

  test('during a tool call, waits the grace TASKS_DISPATCH_RECONCILE_GRACE_MS sets', async () => {
    const startedAt = new Date();
    process.env.TASKS_DISPATCH_RECONCILE_GRACE_MS = '5000';
    try {
      const { taskId } = await interruptedTask({
        onEnter: { dispatch: { kind: 'tool', tool_id: toolId } },
        automationStatus: 'running',
        activeDispatch: {
          kind: 'tool_call',
          id: null,
          status: 'running',
          started_at: startedAt.toISOString(),
        },
      });
      await flushTaskAutomations();
      const [item] = await taskDispatchItems(taskId);
      // The default call timeout and the configured grace.
      expect(item!.availableAt.getTime()).toBe(startedAt.getTime() + 305_000);
    } finally {
      delete process.env.TASKS_DISPATCH_RECONCILE_GRACE_MS;
    }
  });

  test('during a tool call long over, settled unknown, fires on_unknown and announces it', async () => {
    const { taskId, token } = await interruptedTask({
      onEnter: {
        dispatch: { kind: 'tool', tool_id: toolId, on_interrupted: 'unknown' },
        on_unknown: 'fail',
      },
      automationStatus: 'running',
      activeDispatch: {
        kind: 'tool_call',
        id: null,
        status: 'running',
        started_at: new Date(Date.now() - 400_000).toISOString(),
      },
    });
    const [event] = await captureEvents({
      type: 'tasks.automation_unknown',
      where: (e) => {
        return e.resourceId === taskId;
      },
      action: async () => {
        await flushTaskAutomations();
      },
    });
    expect(event!.data).toMatchObject({
      tool_id: toolId,
      attempt: 1,
      idempotency_key: `${taskId}:${token}:1`,
    });
    expect((await readTask(taskId)).state).toBe('failed');
    expect(await movesOf(taskId, 'fail')).toMatchObject([
      { principal_type: 'automation', tool_id: toolId },
    ]);
    expect(toolCalls).toHaveLength(0);
  });

  test.each([
    { status: 'completed', transition: 'finish' },
    { status: 'failed', transition: 'fail' },
  ])(
    'between committing $status and routing it, routes it once',
    async ({ status, transition }) => {
      const { taskId } = await interruptedTask({
        onEnter: { dispatch: { kind: 'agent', agent_id: agentId } },
        automationStatus: status,
        activeDispatch: { kind: 'generation', id: 'gen_settled', status },
      });
      await flushTaskAutomations();
      expect(mockCreateGeneration).not.toHaveBeenCalled();
      expect(await movesOf(taskId, transition)).toMatchObject([
        { generation_id: 'gen_settled' },
      ]);
    }
  );

  test('and whose task has moved on, does nothing', async () => {
    const { taskId } = await interruptedTask({
      onEnter: { dispatch: { kind: 'agent', agent_id: agentId } },
      automationStatus: null,
      activeDispatch: null,
      payload: { token: 1 },
    });
    await flushTaskAutomations();
    expect(mockCreateGeneration).not.toHaveBeenCalled();
    expect((await readTask(taskId)).automation_status).toBeNull();
  });

  test('is failed once its deliveries run out', async () => {
    const spy = jest
      .spyOn(tasksAutomationModule, 'runStateAutomation')
      .mockRejectedValue(new Error('database gone'));
    try {
      const taskId = await workingTask({
        dispatch: { kind: 'agent', agent_id: agentId },
      });
      for (let hour = 1; hour < taskDispatchQueue.attempts; hour += 1) {
        await drainAt(hour * HOUR_MS);
      }
      const deliveries = spy.mock.calls.filter(([{ payload }]) => {
        return payload.taskId === taskId;
      });
      expect(deliveries).toHaveLength(taskDispatchQueue.attempts);
      // Nothing was started, so no cause is there for `on_failure` to record.
      const task = await readTask(taskId);
      expect(task.state).toBe('working');
      expect(task.automation_status).toBe('failed');
    } finally {
      spy.mockRestore();
    }
  });

  /** Delivers the task's item until its deliveries run out, each one failing. */
  const exhaustDeliveries = async () => {
    const spy = jest
      .spyOn(tasksAutomationModule, 'runStateAutomation')
      .mockRejectedValue(new Error('database gone'));
    try {
      await flushTaskAutomations();
      for (let hour = 1; hour < taskDispatchQueue.attempts; hour += 1) {
        await drainAt(hour * HOUR_MS);
      }
    } finally {
      spy.mockRestore();
    }
  };

  test('fires on_failure once its deliveries run out with no outcome', async () => {
    const { taskId } = await interruptedTask({
      onEnter: { dispatch: { kind: 'agent', agent_id: agentId } },
      automationStatus: 'running',
      activeDispatch: {
        kind: 'generation',
        id: 'gen_lost',
        status: 'running',
      },
    });
    await exhaustDeliveries();
    expect((await readTask(taskId)).state).toBe('failed');
    expect(await movesOf(taskId, 'fail')).toMatchObject([
      { generation_id: 'gen_lost' },
    ]);
  });

  test('is surfaced as unrouted once its deliveries run out with its outcome not routed', async () => {
    const { taskId } = await interruptedTask({
      onEnter: { dispatch: { kind: 'agent', agent_id: agentId } },
      automationStatus: 'completed',
      activeDispatch: {
        kind: 'generation',
        id: 'gen_settled',
        status: 'completed',
      },
    });
    const events = await captureEvents({
      type: 'tasks.automation_unrouted',
      where: (e) => {
        return e.resourceId === taskId;
      },
      action: exhaustDeliveries,
    });
    expect(events).toHaveLength(1);
    const task = await readTask(taskId);
    expect(task.state).toBe('working');
    expect(task.automation_status).toBe('unrouted');
  });
});

describe("the task's tool_context", () => {
  const enterWith = async (onEnter: object, token: string) => {
    const taskId = await idleTask(onEnter);
    await move(taskId, 'work', { token });
    await flushTaskAutomations();
    return taskId;
  };

  const queuedText = async () => {
    const items = await db.QueueItem.findAll({
      where: { queue: [taskDispatchQueue.name, taskRunWaitQueue.name] },
    });
    return {
      queues: new Set(
        items.map((item) => {
          return item.queue;
        })
      ),
      text: JSON.stringify(items),
    };
  };

  const agentRetry = () => {
    return {
      dispatch: { kind: 'agent', agent_id: agentId },
      retry: { max_attempts: 2, backoff_seconds: 1800 },
    };
  };

  const contextsSent = () => {
    return mockCreateGeneration.mock.calls.map(([call]) => {
      return call.toolContext;
    });
  };

  test('is on no item, of a retry, a resume or a wait', async () => {
    const token = secretSentinel({ label: 'queued-context' });
    mockCreateGeneration.mockRejectedValue(agentDown());
    const taskId = await enterWith(agentRetry(), token);
    await enterWith(
      {
        dispatch: {
          kind: 'orchestration',
          orchestration_id: sleepingOrchestrationId,
        },
      },
      token
    );
    const waiting = await queuedText();
    expect(waiting.queues).toEqual(
      new Set([taskDispatchQueue.name, taskRunWaitQueue.name])
    );
    expect(waiting.text).not.toContain(token);

    await post(`tasks/${taskId}/pause`, {});
    await post(`tasks/${taskId}/resume`, {});
    await flushTaskAutomations();
    expect(await taskDispatchItems(taskId)).toHaveLength(1);
    expect((await queuedText()).text).not.toContain(token);
  });

  test('of the visit is what its retry runs with', async () => {
    mockCreateGeneration.mockRejectedValueOnce(agentDown());
    const taskId = await enterWith(agentRetry(), 'visit');
    mockCreateGeneration.mockResolvedValueOnce(completedGeneration('gen_two'));
    await drainAt(HOUR_MS);
    expect((await readTask(taskId)).state).toBe('done');
    expect(contextsSent()).toEqual([{ token: 'visit' }, { token: 'visit' }]);
  });

  test('replaced by a move waiting for approval, ends the retries instead of lending it', async () => {
    mockCreateGeneration.mockRejectedValueOnce(agentDown());
    const taskId = await enterWith(agentRetry(), 'visit');
    await move(taskId, 'gated', { token: 'requester' });
    await drainAt(HOUR_MS);

    expect(contextsSent()).toEqual([{ token: 'visit' }]);
    // The gate holds every other move, `on_failure` included.
    const task = await readTask(taskId);
    expect(task.automation_status).toBe('failed');
    expect(task.active_dispatch).toMatchObject({
      id: 'gen_down',
      status: 'failed',
      attempt: 1,
    });
  });

  test('replaced while a redelivered call waits, is not sent with it', async () => {
    const { taskId } = await interruptedTask({
      onEnter: {
        dispatch: { kind: 'tool', tool_id: toolId },
        retry: { max_attempts: 2 },
      },
      automationStatus: 'running',
      activeDispatch: {
        kind: 'tool_call',
        id: null,
        status: 'running',
        attempt: 2,
        started_at: new Date(Date.now() - 400_000).toISOString(),
      },
      payload: { attempt: 2, toolContextDigest: 'of-another-bag' },
    });
    await flushTaskAutomations();
    expect(toolCalls).toHaveLength(0);
    expect((await readTask(taskId)).state).toBe('failed');
  });
});

describe('a dispatch someone resumed', () => {
  let narrowKey: { id: string; key: string };

  beforeAll(async () => {
    const policy = await authenticatedTestClient(adminToken)
      .post('/api/v1/policies')
      .send({
        document: {
          statement: [
            { effect: 'Allow', action: ['tasks:*', 'orchestrations:*'] },
          ],
        },
      });
    expect(policy.status).toBe(201);
    const key = await api()
      .post('/api/v1/api-keys')
      .send({
        name: 'narrow',
        project_id: projectId,
        policy_ids: [policy.body.id],
      });
    expect(key.status).toBe(201);
    narrowKey = key.body;
  });

  /** A task whose `working` dispatch a pause held and the narrow key resumed. */
  const resumedByKey = async (onEnter: object): Promise<string> => {
    const taskId = await idleTask(onEnter);
    await post(`tasks/${taskId}/pause`, {});
    await move(taskId, 'work');
    await flushTaskAutomations();
    const resumed = await authenticatedTestClient(narrowKey.key)
      .post(`/api/v1/tasks/${taskId}/resume`)
      .send({});
    expect(resumed.status).toBe(200);
    await flushTaskAutomations();
    return taskId;
  };

  const heldToKey = () => {
    return expect.objectContaining({
      caps: expect.arrayContaining([{ kind: 'key', key: narrowKey.id }]),
    });
  };

  test('is held to the resumer on its retry too', async () => {
    mockCreateGeneration.mockRejectedValueOnce(agentDown());
    const taskId = await resumedByKey({
      dispatch: { kind: 'agent', agent_id: agentId },
      retry: { max_attempts: 2, backoff_seconds: 1800 },
    });
    mockCreateGeneration.mockResolvedValueOnce(completedGeneration('gen_two'));
    await drainAt(HOUR_MS);

    expect((await readTask(taskId)).state).toBe('done');
    expect(
      mockCreateGeneration.mock.calls.map(([call]) => {
        return call.authority;
      })
    ).toEqual([heldToKey(), heldToKey()]);
  });

  test('is held to the resumer on the attempt after a wait for a run', async () => {
    const taskId = await resumedByKey({
      dispatch: {
        kind: 'orchestration',
        orchestration_id: sleepingOrchestrationId,
      },
      retry: { max_attempts: 2 },
    });
    const runIdOf = async () => {
      return String((await readTask(taskId)).active_dispatch?.id);
    };
    const first = await runIdOf();
    await post(`orchestration-runs/${first}/cancel`, {});
    await flushTaskAutomations();
    const second = await runIdOf();
    expect(second).not.toBe(first);

    const runs = await db.OrchestrationRun.findAll({
      where: { publicId: [first, second] },
    });
    expect(
      runs.map((run) => {
        return run.authority;
      })
    ).toEqual([heldToKey(), heldToKey()]);
  });

  test.each([
    { form: 'of another release', resumedBy: { kind: 'later', by: 'key_1' } },
    { form: 'that is no object', resumedBy: 'key_1' },
    { form: 'that is null', resumedBy: null },
  ])(
    'by a resumer $form, runs under no authority, never the task’s',
    async ({ resumedBy }) => {
      const { taskId } = await interruptedTask({
        onEnter: { dispatch: { kind: 'tool', tool_id: toolId } },
        automationStatus: null,
        activeDispatch: null,
        payload: { ...JSON.parse(JSON.stringify({ resumedBy })) },
      });
      await flushTaskAutomations();
      expect(toolCalls).toHaveLength(0);
      expect((await readTask(taskId)).state).toBe('failed');
    }
  );

  test('by no one, runs under the task’s own authority', async () => {
    const { taskId } = await interruptedTask({
      onEnter: { dispatch: { kind: 'tool', tool_id: toolId } },
      automationStatus: null,
      activeDispatch: null,
    });
    await flushTaskAutomations();
    expect(toolCalls).toHaveLength(1);
    expect((await readTask(taskId)).state).toBe('done');
  });
});
