import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { pollGet } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

// A local HTTP server stands in for the tool's target: the network hop is the
// only thing not run for real.
type Call = { idempotencyKey: string | undefined };

describe('task tool dispatch: idempotency key and on_interrupted', () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;
  let toolServer: http.Server;
  let toolServerUrl: string;
  let calls: Call[];
  let failuresLeft: number;
  // Set to hold the tool's response until the test resolves it.
  let held: Promise<void> | null;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'tool-interrupt',
      policyActions: [
        'tools:CallTool',
        'tools:CreateTool',
        'workflows:CreateWorkflow',
        'workflows:GetWorkflow',
        'tasks:CreateTask',
        'tasks:GetTask',
        'tasks:TransitionTask',
      ],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;

    toolServer = http.createServer((req, res) => {
      req.resume();
      req.on('end', async () => {
        const header = req.headers['idempotency-key'];
        calls.push({
          idempotencyKey: typeof header === 'string' ? header : undefined,
        });
        if (held) await held;
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          res.statusCode = 500;
          res.end('boom');
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => {
      toolServer.listen(0, '127.0.0.1', resolve);
    });
    const { port } = toolServer.address() as AddressInfo;
    toolServerUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      toolServer.close(() => {
        resolve();
      });
    });
  });

  beforeEach(() => {
    calls = [];
    failuresLeft = 0;
    held = null;
  });

  const createHttpTool = async (): Promise<string> => {
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: `charge-${Math.random().toString(36).slice(2)}`,
        type: 'http',
        execute: { url: `${toolServerUrl}/charge`, method: 'POST' },
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const writeWorkflow = (args: {
    initial: 'idle' | 'calling';
    dispatch: Record<string, unknown>;
    onEnter?: Record<string, unknown>;
  }) => {
    return authenticatedTestClient(userToken)
      .post('/api/v1/workflows')
      .send({
        project_id: projectId,
        name: `charge-${Math.random().toString(36).slice(2)}`,
        states: [
          { name: 'idle', initial: args.initial === 'idle', kind: 'human' },
          {
            name: 'calling',
            initial: args.initial === 'calling',
            on_enter: {
              dispatch: args.dispatch,
              on_complete: [{ when: true, transition: 'to_done' }],
              on_failure: 'to_failed',
              ...args.onEnter,
            },
          },
          { name: 'done', terminal: true },
          { name: 'failed', terminal: true },
          { name: 'unsure', terminal: true },
        ],
        transitions: [
          { name: 'to_calling', from: ['idle'], to: 'calling' },
          { name: 'to_done', from: ['calling'], to: 'done' },
          { name: 'to_failed', from: ['calling'], to: 'failed' },
          { name: 'to_unsure', from: ['calling'], to: 'unsure' },
        ],
      });
  };

  const createTask = async (workflowId: string): Promise<string> => {
    const res = await authenticatedTestClient(userToken)
      .post('/api/v1/tasks')
      .send({
        project_id: projectId,
        workflow_id: workflowId,
        title: 'pay',
        payload: {},
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const pollTask = (args: {
    taskId: string;
    predicate: (task: Record<string, unknown>) => boolean;
  }) => {
    return pollGet({
      token: userToken,
      path: `/api/v1/tasks/${args.taskId}`,
      select: (body) => {
        return body;
      },
      predicate: args.predicate,
    });
  };

  describe('Idempotency-Key', () => {
    test('an http tool dispatched by on_enter receives the attempt key', async () => {
      const toolId = await createHttpTool();
      const wf = await writeWorkflow({
        initial: 'calling',
        dispatch: { kind: 'tool', tool_id: toolId },
      });
      expect(wf.status).toBe(201);
      const taskId = await createTask(wf.body.id);

      await pollTask({
        taskId,
        predicate: (t) => {
          return t.state === 'done';
        },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.idempotencyKey).toMatch(
        new RegExp(`^${taskId}:\\d+:1$`)
      );
    });

    test('a retry sends a new key for the same state entry', async () => {
      failuresLeft = 1;
      const toolId = await createHttpTool();
      const wf = await writeWorkflow({
        initial: 'calling',
        dispatch: { kind: 'tool', tool_id: toolId },
        onEnter: { retry: { max_attempts: 2, backoff_seconds: 0 } },
      });
      expect(wf.status).toBe(201);
      const taskId = await createTask(wf.body.id);

      await pollTask({
        taskId,
        predicate: (t) => {
          return t.state === 'done';
        },
      });
      const keys = calls.map((c) => {
        return c.idempotencyKey ?? '';
      });
      expect(keys).toHaveLength(2);
      const entry = keys[0]!.split(':')[1];
      expect(keys).toEqual([`${taskId}:${entry}:1`, `${taskId}:${entry}:2`]);
    });

    test('a running tool call records when its attempt started', async () => {
      let release: () => void = () => {};
      held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const toolId = await createHttpTool();
      const wf = await writeWorkflow({
        initial: 'calling',
        dispatch: { kind: 'tool', tool_id: toolId },
      });
      const taskId = await createTask(wf.body.id);

      try {
        const running = await pollTask({
          taskId,
          predicate: (t) => {
            return calls.length === 1 && t.automation_status === 'running';
          },
        });
        const dispatch = running.active_dispatch as Record<string, unknown>;
        expect(dispatch).toMatchObject({
          kind: 'tool_call',
          id: null,
          status: 'running',
        });
        expect(Date.parse(String(dispatch.started_at))).not.toBeNaN();
      } finally {
        release();
      }
      await pollTask({
        taskId,
        predicate: (t) => {
          return t.state === 'done';
        },
      });
    });
  });

  describe('POST /api/v1/workflows', () => {
    test('reads back on_interrupted and on_unknown as written', async () => {
      const toolId = await createHttpTool();
      const wf = await writeWorkflow({
        initial: 'idle',
        dispatch: { kind: 'tool', tool_id: toolId, on_interrupted: 'unknown' },
        onEnter: { on_unknown: 'to_unsure' },
      });
      expect(wf.status).toBe(201);
      const read = await authenticatedTestClient(userToken).get(
        `/api/v1/workflows/${wf.body.id}`
      );
      expect(read.status).toBe(200);
      const calling = read.body.states.find((s: { name: string }) => {
        return s.name === 'calling';
      });
      expect(calling.on_enter.dispatch.on_interrupted).toBe('unknown');
      expect(calling.on_enter.on_unknown).toBe('to_unsure');
    });

    const problemsOf = (body: {
      error: { meta: { problems: Array<{ code: string; path: string }> } };
    }) => {
      return body.error.meta.problems.map((p) => {
        return { code: p.code, path: p.path };
      });
    };

    test('retry with on_interrupted unknown is 400 at the retry path', async () => {
      const toolId = await createHttpTool();
      const wf = await writeWorkflow({
        initial: 'idle',
        dispatch: { kind: 'tool', tool_id: toolId, on_interrupted: 'unknown' },
        onEnter: { retry: { max_attempts: 2 } },
      });
      expect(wf.status).toBe(400);
      expect(wf.body.error.code).toBe('WORKFLOW_VALIDATION_FAILED');
      expect(problemsOf(wf.body)).toEqual([
        { code: 'FIELD_NOT_ALLOWED', path: 'states[1].on_enter.retry' },
      ]);
    });

    test('on_interrupted on an orchestration dispatch is 400', async () => {
      const wf = await writeWorkflow({
        initial: 'idle',
        dispatch: {
          kind: 'orchestration',
          orchestration_id: 'orc_missing',
          on_interrupted: 'redeliver',
        },
      });
      expect(wf.status).toBe(400);
      expect(problemsOf(wf.body)).toContainEqual({
        code: 'FIELD_NOT_ALLOWED',
        path: 'states[1].on_enter.dispatch.on_interrupted',
      });
    });

    test('on_unknown without on_interrupted unknown is 400', async () => {
      const toolId = await createHttpTool();
      const wf = await writeWorkflow({
        initial: 'idle',
        dispatch: { kind: 'tool', tool_id: toolId },
        onEnter: { on_unknown: 'to_unsure' },
      });
      expect(wf.status).toBe(400);
      expect(problemsOf(wf.body)).toEqual([
        { code: 'FIELD_NOT_ALLOWED', path: 'states[1].on_enter.on_unknown' },
      ]);
    });

    test('on_unknown naming no transition is 400', async () => {
      const toolId = await createHttpTool();
      const wf = await writeWorkflow({
        initial: 'idle',
        dispatch: { kind: 'tool', tool_id: toolId, on_interrupted: 'unknown' },
        onEnter: { on_unknown: 'to_nowhere' },
      });
      expect(wf.status).toBe(400);
      expect(problemsOf(wf.body)).toEqual([
        { code: 'UNKNOWN_TRANSITION', path: 'states[1].on_enter.on_unknown' },
      ]);
    });

    test('an on_interrupted outside the enum is 400', async () => {
      const toolId = await createHttpTool();
      const wf = await writeWorkflow({
        initial: 'idle',
        dispatch: { kind: 'tool', tool_id: toolId, on_interrupted: 'twice' },
      });
      expect(wf.status).toBe(400);
    });
  });
});
