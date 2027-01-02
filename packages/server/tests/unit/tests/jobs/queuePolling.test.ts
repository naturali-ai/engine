import { db } from 'src/db';
import { enqueue, type Queue, registerQueue } from 'src/lib/queue';
import { startQueueWorker, stopQueueWorker } from 'src/lib/queues';

import { pollUntil } from '../../fixtures/poll';

const FAST_MS = 100;
const SLOW_MS = 300;

const polls = new Map<string, number>();
const claimedAt = new Map<string, number>();

const registerPolledQueue = (args: {
  name: string;
  intervalMs: number;
  /** What a claim that finds an item takes. */
  claimMs?: number;
}): Queue => {
  const queue = {
    name: args.name,
    leaseTtlMs: () => {
      return 60_000;
    },
    attempts: 2,
    onInterrupted: 'repeat',
    ...(args.claimMs && {
      due: `(SELECT true FROM pg_sleep(${args.claimMs / 1000}))`,
    }),
    onClaimed: () => {
      claimedAt.set(args.name, performance.now());
    },
  } satisfies Queue;
  registerQueue({
    queue,
    handle: async () => {},
    retryDelayMs: () => {
      return 1000;
    },
    onFailed: async () => {},
    onPolled: () => {
      polls.set(args.name, (polls.get(args.name) ?? 0) + 1);
    },
    worker: {
      batch: () => {
        return 1;
      },
      intervalMs: args.intervalMs,
    },
  });
  return queue;
};

const fast = registerPolledQueue({
  name: 'test_polled_fast',
  intervalMs: FAST_MS,
});
const slow = registerPolledQueue({
  name: 'test_polled_slow',
  intervalMs: SLOW_MS,
});
const stuck = registerPolledQueue({
  name: 'test_polled_stuck',
  intervalMs: FAST_MS,
  claimMs: 2000,
});

const pollsOf = (queue: Queue): number => {
  return polls.get(queue.name) ?? 0;
};

const untilPolled = (args: { queue: Queue; times: number }) => {
  return pollUntil({
    read: () => {
      return pollsOf(args.queue);
    },
    done: (count) => {
      return count >= args.times;
    },
  });
};

const untilClaimed = (queue: Queue) => {
  return pollUntil({
    read: () => {
      return claimedAt.has(queue.name);
    },
    done: Boolean,
  });
};

/** Every statement the process sends while `run` does, transactions included. */
const statementsDuring = async (run: () => Promise<unknown>) => {
  const statements: string[] = [];
  const { logging } = db.sequelize.options;
  db.sequelize.options.logging = (sql: string) => {
    statements.push(sql);
  };
  try {
    await run();
  } finally {
    db.sequelize.options.logging = logging;
  }
  return statements;
};

beforeEach(async () => {
  await stopQueueWorker({ timeoutMs: 5000 });
  polls.clear();
  claimedAt.clear();
  await db.QueueItem.destroy({ where: {}, truncate: true });
});

afterEach(async () => {
  await stopQueueWorker({ timeoutMs: 5000 });
});

test('a tick over empty queues is one statement, however many it polls', async () => {
  const statements = await statementsDuring(async () => {
    startQueueWorker();
    await untilPolled({ queue: slow, times: 3 });
    await stopQueueWorker({ timeoutMs: 1000 });
  });
  expect(pollsOf(fast)).toBeGreaterThan(pollsOf(slow));
  // A tick sends its statement before it counts as a poll, so one may be open.
  expect(statements.length).toBeGreaterThanOrEqual(pollsOf(fast));
  expect(statements.length).toBeLessThanOrEqual(pollsOf(fast) + 1);
});

test('only a queue with a due item is claimed', async () => {
  await enqueue({ queue: fast, payload: {} });
  const statements = await statementsDuring(async () => {
    startQueueWorker();
    await untilClaimed(fast);
    await untilPolled({ queue: slow, times: 2 });
  });
  const claims = statements.filter((sql) => {
    return sql.includes('SKIP LOCKED');
  });
  expect(claims.length).toBeGreaterThan(0);
  for (const sql of claims) expect(sql).toContain(fast.name);
});

test('an item that becomes due is claimed within its interval', async () => {
  const availableAt = new Date(Date.now() + SLOW_MS * 1.5);
  await enqueue({ queue: slow, payload: {}, availableAt });
  startQueueWorker();
  await untilPolled({ queue: slow, times: 1 });
  expect(claimedAt.has(slow.name)).toBe(false);
  await untilClaimed(slow);
});

test('an item whose lease lapsed is claimed again', async () => {
  const { id } = await enqueue({ queue: slow, payload: {} });
  const held = { claimedAt: new Date(), attempts: 1 };
  await db.QueueItem.update(
    { ...held, leaseExpiresAt: new Date(Date.now() + 60_000) },
    { where: { id: id as string } }
  );
  startQueueWorker();
  await untilPolled({ queue: slow, times: 2 });
  expect(claimedAt.has(slow.name)).toBe(false);

  await db.QueueItem.update(
    { leaseExpiresAt: new Date(Date.now() - 1) },
    { where: { id: id as string } }
  );
  await untilClaimed(slow);
});

test('a claim that hangs holds up no other queue', async () => {
  await enqueue({ queue: stuck, payload: {} });
  await enqueue({ queue: fast, payload: {} });
  startQueueWorker();
  await untilClaimed(fast);
  expect(claimedAt.has(stuck.name)).toBe(false);
});

test('a tick the database refuses is followed by the next', async () => {
  await enqueue({ queue: fast, payload: {} });
  const refused = jest
    .spyOn(db.sequelize, 'query')
    .mockRejectedValueOnce(new Error('connection lost'));
  try {
    startQueueWorker();
    await untilClaimed(fast);
    expect(refused).toHaveBeenCalled();
  } finally {
    refused.mockRestore();
  }
});
