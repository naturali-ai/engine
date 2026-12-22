import { db } from 'src/db';
import { stopOnSignal } from 'src/lib/backgroundStop';
import { resetOrchestrationQueueDriver } from 'src/lib/orchestration-queue-drivers';
import {
  drainQueueOnce,
  inFlightTaskCount,
  startOrchestrationWorker,
  stopOrchestrationWorker,
} from 'src/lib/orchestrationWorker';
import { startQueueWorker, stopQueueWorker } from 'src/lib/queues';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { type FakeSqs, startFakeSqs } from '../../fixtures/fakeSqs';
import { pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

/**
 * The worker over a queue driver outside the internal queue, and the stop both
 * share. Runs start through the API; the SQS end is the local fake.
 */

let token: string;
let orchestrationId: string;
let fakeSqs: FakeSqs;

const startRun = async () => {
  const res = await authenticatedTestClient(token)
    .post('/api/v1/orchestration-runs')
    .send({ orchestration_id: orchestrationId, input: {} });
  expect(res.status).toBe(201);
  return res.body.id as string;
};

const statusOf = async (publicId: string) => {
  const run = await db.OrchestrationRun.findOne({ where: { publicId } });
  return run!.status;
};

beforeAll(async () => {
  fakeSqs = await startFakeSqs();
  process.env.AWS_ACCESS_KEY_ID = 'test';
  process.env.AWS_SECRET_ACCESS_KEY = 'test';
  process.env.ORCHESTRATION_QUEUE_DRIVER = 'sqs';
  process.env.ORCHESTRATION_QUEUE_SQS_QUEUE_URL = fakeSqs.queueUrl;
  process.env.ORCHESTRATION_QUEUE_SQS_ENDPOINT = fakeSqs.url;
  process.env.ORCHESTRATION_WORKER_INTERVAL_MS = '20';
  resetOrchestrationQueueDriver();

  const setup = await setupProjectWithUsers({
    prefix: 'backgroundstop',
    policyActions: [
      'orchestrations:CreateOrchestration',
      'orchestrations:StartRun',
    ],
    createNoPermUser: false,
  });
  token = setup.userToken;
  const created = await authenticatedTestClient(token)
    .post('/api/v1/orchestrations')
    .send({
      project_id: setup.projectId,
      name: 'external driver',
      nodes: [{ id: 'only', type: 'transform', expression: 'ok' }],
      edges: [],
    });
  expect(created.status).toBe(201);
  orchestrationId = created.body.id;
});

beforeEach(() => {
  process.env.ORCHESTRATION_WORKER_DISABLED = 'true';
  fakeSqs.reset();
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  for (const name of [
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'ORCHESTRATION_QUEUE_DRIVER',
    'ORCHESTRATION_QUEUE_SQS_QUEUE_URL',
    'ORCHESTRATION_QUEUE_SQS_ENDPOINT',
    'ORCHESTRATION_WORKER_INTERVAL_MS',
    'ORCHESTRATION_WORKER_DISABLED',
  ]) {
    delete process.env[name];
  }
  resetOrchestrationQueueDriver();
  await fakeSqs.close();
});

test('a drain drives a run queued on SQS and deletes its message', async () => {
  const run = await startRun();
  expect(await statusOf(run)).toBe('queued');
  expect(await drainQueueOnce()).toBe(1);
  expect(await statusOf(run)).toBe('completed');
  expect(fakeSqs.size()).toBe(0);
});

test('a drive that throws leaves its message for redelivery', async () => {
  await startRun();
  jest
    .spyOn(db.OrchestrationRun, 'findByPk')
    .mockRejectedValueOnce(new Error('database unavailable'));
  expect(await drainQueueOnce()).toBe(1);
  expect(fakeSqs.size()).toBe(1);
  expect(inFlightTaskCount()).toBe(0);
});

test('a queue that cannot be reached drains nothing', async () => {
  process.env.ORCHESTRATION_QUEUE_SQS_QUEUE_URL = '';
  try {
    expect(await drainQueueOnce()).toBe(0);
  } finally {
    process.env.ORCHESTRATION_QUEUE_SQS_QUEUE_URL = fakeSqs.queueUrl;
  }
});

test('the orchestration worker ticks over SQS, which the queue worker leaves alone', async () => {
  const run = await startRun();
  delete process.env.ORCHESTRATION_WORKER_DISABLED;
  startQueueWorker();
  startOrchestrationWorker();
  await pollUntil({
    read: () => {
      return statusOf(run);
    },
    done: (status) => {
      return status === 'completed';
    },
  });
  stopOrchestrationWorker();
  await stopQueueWorker({ timeoutMs: 1000 });
});

// Last: the stop closes the auditor, and with it every audited request.
test('a signal stops the work, waiting for a drive in progress, then exits', async () => {
  let finish = (): void => {};
  const blocked = new Promise<null>((resolve) => {
    finish = () => {
      resolve(null);
    };
  });
  await startRun();
  jest.spyOn(db.OrchestrationRun, 'findByPk').mockReturnValueOnce(blocked);
  const draining = drainQueueOnce();
  await pollUntil({
    read: inFlightTaskCount,
    done: (count) => {
      return count === 1;
    },
  });

  let exited = false;
  jest.spyOn(process, 'exit').mockImplementation((): never => {
    exited = true;
    return undefined as never;
  });
  const onSignal = jest.fn();
  stopOnSignal({ onSignal });
  process.emit('SIGTERM');
  expect(onSignal).toHaveBeenCalledTimes(1);
  expect(exited).toBe(false);

  finish();
  await draining;
  await pollUntil({
    read: () => {
      return exited;
    },
    done: Boolean,
  });
  process.removeAllListeners('SIGINT');
});
