import { db } from 'src/db';
import {
  decisionEvaluations,
  startedPayload,
} from 'src/lib/decisionEvaluationQueue';
import { sweepInterruptedDecisions } from 'src/lib/decisionsScheduler';
import { claimItems, drainQueue, startEffect } from 'src/lib/queue';

import {
  type ChatCompletionsStub,
  startChatCompletionsStub,
  type StubReply,
  textCompletion,
} from '../../fixtures/chatCompletionsStub';
import { captureEvents } from '../../fixtures/eventCapture';
import { pollUntil } from '../../fixtures/poll';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * Machine decisions no request waits for, as items of the
 * `decision_evaluations` queue. This process runs none on its own
 * (`DECISION_WORKER_DISABLED`): each drain is another worker, and a killed one
 * claims an item and does nothing more.
 */
const LEASE_MS = decisionEvaluations.leaseTtlMs() + 1000;
const DAY_MS = 24 * 3600 * 1000;
const CONTENT = secretSentinel({ label: 'judged' });

const later = (ms: number) => {
  return new Date(Date.now() + ms);
};

const drain = (ms = 0) => {
  return drainQueue({ queue: decisionEvaluations, now: later(ms) });
};

const claimAndDie = async () => {
  const claimed = await claimItems({
    queue: decisionEvaluations,
    limit: 10,
    now: later(0),
  });
  expect(claimed).toHaveLength(1);
  return claimed[0];
};

const items = () => {
  return db.QueueItem.findAll({ where: { queue: decisionEvaluations.name } });
};

const QUESTIONS = [
  { type: 'predicate', name: 'approve', instructions: 'Approve it?' },
];

let stub: ChatCompletionsStub;
let token: string;
let projectId: string;
let providerId: string;
let agentId: string;
let toolId: string;

const post = async (path: string, body: object, status = 201) => {
  const res = await authenticatedTestClient(token)
    .post(`/api/v1${path}`)
    .send(body);
  expect({ status: res.status, body: res.body }).toMatchObject({ status });
  return res.body;
};

const read = async (id: string) => {
  const res = await authenticatedTestClient(token).get(
    `/api/v1/decisions/${id}`
  );
  expect(res.status).toBe(200);
  return res.body;
};

const createAgent = async (args: object = {}) => {
  const agent = await post('/agents', {
    project_id: projectId,
    ai_provider_id: providerId,
    name: 'Judge',
    ...args,
  });
  return agent.id as string;
};

const ask = async (args: { type?: string; id?: string } = {}) => {
  const decision = await post('/decisions', {
    project_id: projectId,
    answerer: { type: args.type ?? 'agent', id: args.id ?? agentId },
    questions: QUESTIONS,
    input: CONTENT,
  });
  expect(decision.status).toBe('queued');
  return decision.id as string;
};

const askEscalating = async () => {
  const policy = await post('/policies', {
    project_id: projectId,
    document: {
      statement: [
        { effect: 'Allow', action: ['agents:CreateAgentGeneration'] },
      ],
    },
  });
  const decider = await post('/deciders', {
    project_id: projectId,
    policy_ids: [policy.id],
    name: `escalates-${Date.now()}`,
    answerer: { type: 'agent', id: agentId },
    questions: QUESTIONS,
    escalation: {
      when: { '<': [{ var: 'answers_by_name.approve.probability' }, 0.5] },
      expires_in: 3600,
    },
  });
  const decision = await post(`/deciders/${decider.id}/decisions`, {
    input: CONTENT,
  });
  return decision.id as string;
};

const verdict = (): StubReply => {
  return textCompletion(JSON.stringify({ approve: true }));
};

beforeAll(async () => {
  process.env.DECISION_WORKER_DISABLED = 'true';
  stub = await startChatCompletionsStub({
    routes: {
      '/judge': () => {
        return { body: { answers: [{ name: 'approve', probability: 1 }] } };
      },
    },
  });
  await testClient
    .post('/api/v1/users/bootstrap')
    .send({ username: 'evaladmin', password: 'supersecret' });
  token = await loginAs('evaladmin', 'supersecret');
  projectId = (await post('/projects', { name: 'Evaluations' })).id;
  providerId = (
    await post('/ai-providers', {
      project_id: projectId,
      name: 'Evaluations Provider',
      provider: 'ollama',
      default_model: 'stub-model',
      base_url: stub.baseUrl,
    })
  ).id;
  agentId = await createAgent();
  toolId = (
    await post('/tools', {
      project_id: projectId,
      name: 'judge',
      type: 'http',
      description: 'Judges.',
      parameters: { type: 'object', properties: {} },
      execute: { url: `${stub.baseUrl}/judge`, method: 'POST' },
    })
  ).id;
});

beforeEach(async () => {
  await db.QueueItem.destroy({ where: {}, truncate: true });
  stub.reply(verdict());
  stub.completions.length = 0;
  stub.routeRequests.length = 0;
});

afterAll(async () => {
  delete process.env.DECISION_WORKER_DISABLED;
  await stub.close();
});

describe('a machine decision no request waits for', () => {
  test('interrupted before its model call, any worker starts it again', async () => {
    const id = await ask();
    expect(stub.completions).toHaveLength(0);
    await claimAndDie();
    expect(await drain()).toBe(0);

    expect(await drain(LEASE_MS)).toBe(1);

    expect(await read(id)).toMatchObject({
      status: 'completed',
      answers: [{ name: 'approve', probability: 1 }],
      input: null,
    });
    expect(stub.completions).toHaveLength(1);
    expect(await items()).toHaveLength(0);
  });

  test('interrupted once it started, it is settled and not repeated', async () => {
    const id = await ask();
    const item = await claimAndDie();
    await startEffect({
      queue: decisionEvaluations,
      item,
      payload: startedPayload(item.payload),
    });

    const failed = await captureEvents({
      type: 'decisions.failed',
      where: (event) => {
        return event.resourceId === id;
      },
      action: () => {
        return drain(LEASE_MS);
      },
    });

    expect(failed).toHaveLength(1);
    const settled = await read(id);
    expect(settled.status).toBe('failed');
    expect(settled.error.code).toBe('DECISION_INTERRUPTED');
    expect(stub.completions).toHaveLength(0);
    expect(await drain(DAY_MS)).toBe(0);
  });

  test('interrupted once started, one that escalates goes to a person', async () => {
    const id = await askEscalating();
    const item = await claimAndDie();
    await startEffect({ queue: decisionEvaluations, item });
    await drain(LEASE_MS);
    const settled = await read(id);
    expect(settled.status).toBe('pending');
    expect(settled.escalated_from.error.code).toBe('DECISION_INTERRUPTED');
  });

  test('a tool answers one from any worker, once', async () => {
    const id = await ask({ type: 'tool', id: toolId });
    await claimAndDie();
    await drain(LEASE_MS);
    expect((await read(id)).status).toBe('completed');
    expect(stub.routeRequests).toHaveLength(1);
  });

  test('a cancelled one asks nothing', async () => {
    const id = await ask();
    await post(`/decisions/${id}/cancel`, {}, 200);
    expect(await drain()).toBe(1);
    expect(stub.completions).toHaveLength(0);
    expect((await read(id)).status).toBe('cancelled');
  });

  test('a cancelled one an attempt left unread stays cancelled', async () => {
    const id = await ask();
    await db.QueueItem.update(
      {
        failures: decisionEvaluations.attempts - 1,
        payload: { decision_id: id, evaluation: 'unreadable' },
      },
      { where: {} }
    );
    await post(`/decisions/${id}/cancel`, {}, 200);
    const events = await captureEvents({
      type: 'decisions.cancelled',
      where: (event) => {
        return event.resourceId === id;
      },
      action: () => {
        return drain();
      },
    });
    expect(events).toHaveLength(0);
    expect((await read(id)).status).toBe('cancelled');
  });

  test('the lease sweep leaves one that waits on the queue', async () => {
    const id = await ask();
    await sweepInterruptedDecisions({ now: later(DAY_MS) });
    expect((await read(id)).status).toBe('queued');
  });

  test('a waited one stays in its request', async () => {
    const decision = await post('/decisions', {
      project_id: projectId,
      answerer: { type: 'agent', id: agentId },
      questions: QUESTIONS,
      input: 'now',
      wait: true,
    });
    expect(decision.status).toBe('completed');
    expect(await items()).toHaveLength(0);
  });

  test('a worker that lost its item settles nothing', async () => {
    const id = await ask();
    let taken = false;
    const original = db.Decision.update.bind(db.Decision);
    // The item is handed over between the evaluation's claim and its start.
    const spy = jest
      .spyOn(db.Decision, 'update')
      .mockImplementationOnce(async (...args: Parameters<typeof original>) => {
        const result = await original(...args);
        await db.QueueItem.increment('attempts', { by: 1, where: {} });
        taken = true;
        return result;
      });
    await drain();
    spy.mockRestore();
    expect(taken).toBe(true);
    expect((await read(id)).status).toBe('running');
    expect(stub.completions).toHaveLength(0);

    await drain(LEASE_MS);
    expect((await read(id)).status).toBe('completed');
    expect(stub.completions).toHaveLength(1);
  });
});

describe('what an item holds', () => {
  test('the input is encrypted, and gone once the evaluation starts', async () => {
    const id = await ask();
    expect(JSON.stringify(await items())).not.toContain(CONTENT);
    let atCall: unknown;
    stub.reply(async () => {
      atCall = (await items()).map(({ effectStartedAt, payload }) => {
        return { payload, started: effectStartedAt !== null };
      });
      return verdict();
    });
    await drain();
    expect(atCall).toEqual([{ payload: { decision_id: id }, started: true }]);
    expect(JSON.stringify(stub.completions[0].body)).toContain(CONTENT);
  });

  test('an item that ends without its evaluation starting keeps none', async () => {
    const id = await ask();
    await db.QueueItem.update(
      { failures: decisionEvaluations.attempts - 1 },
      { where: {} }
    );
    await claimAndDie();
    await drain(LEASE_MS);
    const [failed] = await items();
    expect(failed.failedAt).not.toBeNull();
    expect(failed.payload).toEqual({ decision_id: id });
    expect((await read(id)).error.code).toBe('DECISION_INTERRUPTED');
  });

  test('a zero-retention agent’s is never written: it stays in its process', async () => {
    const id = await ask({
      id: await createAgent({ trace_content_mode: 'none' }),
    });
    expect(await items()).toHaveLength(0);
    const settled = await pollUntil({
      read: () => {
        return read(id);
      },
      done: (decision) => {
        return !['queued', 'running'].includes(decision.status);
      },
    });
    expect(settled.status).toBe('completed');
  });

  test('a zero-retention evaluation that cannot run is left to the lease sweep', async () => {
    const zeroRetention = await createAgent({ trace_content_mode: 'none' });
    // Its first write, which moves the decision to `running`.
    const update = jest
      .spyOn(db.Decision, 'update')
      .mockRejectedValueOnce(new Error('the database went away'));
    try {
      const id = await ask({ id: zeroRetention });
      await pollUntil({
        read: () => {
          return update.mock.calls.length;
        },
        done: (calls) => {
          return calls === 1;
        },
      });
      expect((await read(id)).status).toBe('queued');

      await sweepInterruptedDecisions({ now: later(DAY_MS) });

      const settled = await pollUntil({
        read: () => {
          return read(id);
        },
        done: ({ status }) => {
          return status !== 'queued';
        },
      });
      expect(settled.error.code).toBe('DECISION_INTERRUPTED');
    } finally {
      update.mockRestore();
    }
  });
});
