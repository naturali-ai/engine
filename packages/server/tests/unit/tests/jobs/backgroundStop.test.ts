import { db } from 'src/db';
import { auditor } from 'src/lib/auditor';
import { stopGraceMs, stopOnSignal } from 'src/lib/backgroundStop';
import { resetOrchestrationQueueDriver } from 'src/lib/orchestration-queue-drivers';
import {
  drainQueueOnce,
  inFlightTaskCount,
  startOrchestrationWorker,
  stopOrchestrationWorker,
} from 'src/lib/orchestrationWorker';
import {
  drainQueue,
  enqueue,
  heldItemCount,
  registerQueue,
} from 'src/lib/queue';
import { startQueueWorker, stopQueueWorker } from 'src/lib/queues';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { type FakeSqs, startFakeSqs } from '../../fixtures/fakeSqs';
import { pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

/**
 * The worker over a queue driver outside the internal queue, and the stop both
 * share. Runs start through the API; the SQS end is the local fake.
 */

/** Stands for a session turn: an item that runs as long as `runTurn` takes. */
const turns = {
  name: 'test_background_stop_turns',
  leaseTtlMs: () => {
    return 60_000;
  },
  attempts: 'unlimited',
  onInterrupted: 'repeat',
} as const;
let runTurn: () => Promise<void> = async () => {};
registerQueue({
  queue: turns,
  handle: () => {
    return runTurn();
  },
  retryDelayMs: () => {
    return 1000;
  },
  worker: {
    batch: () => {
      return 1;
    },
    intervalMs: 60_000,
    disabledEnv: 'TEST_BACKGROUND_STOP_TURNS_DISABLED',
  },
});

const turnItem = () => {
  return db.QueueItem.findOne({ where: { queue: turns.name } });
};

const sleep = (ms: number) => {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
};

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
    'BACKGROUND_STOP_GRACE_MS',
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

test('a claim that returns after the stop began runs nothing and gives its items back', async () => {
  const runs = jest.fn();
  runTurn = async () => {
    runs();
  };
  let read = (): void => {};
  const claimRead = new Promise<void>((resolve) => {
    read = resolve;
  });
  let goOn = (): void => {};
  const resumed = new Promise<void>((resolve) => {
    goOn = resolve;
  });
  const query = db.sequelize.query.bind(db.sequelize);
  let held = false;
  jest
    .spyOn(db.sequelize, 'query')
    .mockImplementation(async (...args: Parameters<typeof query>) => {
      const result = await query(...args);
      if (!held && String(args[0]).includes('SKIP LOCKED')) {
        held = true;
        read();
        await resumed;
      }
      return result;
    });
  startQueueWorker();
  await enqueue({ queue: turns, payload: {} });
  const draining = drainQueue({ queue: turns });
  await claimRead;
  const stopping = stopQueueWorker({ timeoutMs: 1000 });
  goOn();
  expect(await draining).toBe(0);
  await stopping;
  expect(runs).not.toHaveBeenCalled();
  expect((await turnItem())?.claimedAt).toBeNull();
  await db.QueueItem.destroy({ where: { queue: turns.name } });
});

describe('the stop grace', () => {
  test('is 20 seconds unless the deployment sets a positive integer', () => {
    delete process.env.BACKGROUND_STOP_GRACE_MS;
    expect(stopGraceMs()).toBe(20_000);
    process.env.BACKGROUND_STOP_GRACE_MS = '60000';
    expect(stopGraceMs()).toBe(60_000);
    for (const value of ['', 'soon', '0', '-5', '1.5']) {
      process.env.BACKGROUND_STOP_GRACE_MS = value;
      expect(stopGraceMs()).toBe(20_000);
    }
  });

  /** Starts a turn, then stops the process on `SIGTERM` while it runs. */
  const signalDuringTurn = async (args: { turnMs: number }) => {
    jest.spyOn(auditor, 'close').mockResolvedValue(undefined);
    let exited = false;
    jest.spyOn(process, 'exit').mockImplementation((): never => {
      exited = true;
      return undefined as never;
    });
    const runs = jest.fn();
    runTurn = async () => {
      runs();
      await sleep(args.turnMs);
    };
    startQueueWorker();
    await enqueue({ queue: turns, payload: {} });
    const draining = drainQueue({ queue: turns });
    await pollUntil({
      read: () => {
        return heldItemCount({ queue: turns });
      },
      done: (count) => {
        return count === 1;
      },
    });
    const signalledAt = Date.now();
    stopOnSignal();
    process.emit('SIGTERM');
    await pollUntil({
      read: () => {
        return exited;
      },
      done: Boolean,
    });
    process.removeAllListeners('SIGINT');
    return { runs, draining, exitedAfterMs: Date.now() - signalledAt };
  };

  test('a turn that ends within it completes once before the process exits', async () => {
    process.env.BACKGROUND_STOP_GRACE_MS = '5000';
    const { runs, draining, exitedAfterMs } = await signalDuringTurn({
      turnMs: 1500,
    });
    await draining;
    expect(runs).toHaveBeenCalledTimes(1);
    expect(exitedAfterMs).toBeGreaterThanOrEqual(1000);
    expect(await turnItem()).toBeNull();
  });

  test('a turn past it goes back to its queue, and the process does not wait for it', async () => {
    process.env.BACKGROUND_STOP_GRACE_MS = '300';
    const { draining, exitedAfterMs } = await signalDuringTurn({
      turnMs: 4000,
    });
    expect(exitedAfterMs).toBeLessThan(3000);
    expect((await turnItem())?.claimedAt).toBeNull();
    await draining;
  });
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
