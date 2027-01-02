import { db } from 'src/db';
import {
  enqueue,
  type Queue,
  registerQueue,
  startQueueWorker,
  stopQueueWorker,
} from 'src/lib/queue';

import { pollUntil } from '../../fixtures/poll';

const CLAIM_MS = 40;
const INTERVAL_MS = 300;

const claimedAt = new Map<string, number>();

/** A claim of it that finds an item takes `claimMs`. */
const registerSlowQueue = (args: {
  name: string;
  claimMs: number;
  intervalMs: number;
}): Queue => {
  const queue = {
    name: args.name,
    leaseTtlMs: () => {
      return 60_000;
    },
    attempts: 2,
    onInterrupted: 'fail',
    due: `(SELECT true FROM pg_sleep(${args.claimMs / 1000}))`,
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
    worker: {
      batch: () => {
        return 1;
      },
      concurrency: () => {
        return 1;
      },
      intervalMs: args.intervalMs,
    },
  });
  return queue;
};

const polled = ['a', 'b', 'c'].map((name) => {
  return registerSlowQueue({
    name: `test_polled_${name}`,
    claimMs: CLAIM_MS,
    intervalMs: INTERVAL_MS,
  });
});
const stuck = registerSlowQueue({
  name: 'test_polled_stuck',
  claimMs: 2000,
  intervalMs: INTERVAL_MS,
});
const last = registerSlowQueue({
  name: 'test_polled_last',
  claimMs: 0,
  intervalMs: INTERVAL_MS,
});

/** Claimed from the second tick on, which the server's own queues do not share. */
const enqueueForSecondTick = async (queues: Queue[]): Promise<void> => {
  const availableAt = new Date(Date.now() + INTERVAL_MS / 2);
  for (const queue of queues) {
    await enqueue({ queue, payload: {}, availableAt });
  }
};

const claimTimes = (queues: Queue[]): number[] => {
  return queues.flatMap((queue) => {
    return claimedAt.get(queue.name) ?? [];
  });
};

beforeEach(async () => {
  claimedAt.clear();
  await db.QueueItem.destroy({ where: {}, truncate: true });
});

afterEach(async () => {
  await stopQueueWorker({ timeoutMs: 5000 });
});

test('the queues polled on one tick are claimed one after another', async () => {
  await enqueueForSecondTick(polled);
  startQueueWorker();
  const times = await pollUntil({
    read: () => {
      return claimTimes(polled);
    },
    done: (value) => {
      return value.length === polled.length;
    },
  });
  const [first, second, third] = times.sort((a, b) => {
    return a - b;
  });
  expect(second - first).toBeGreaterThanOrEqual(CLAIM_MS * 0.75);
  expect(third - second).toBeGreaterThanOrEqual(CLAIM_MS * 0.75);
});

test('a claim that hangs holds up no other queue', async () => {
  await enqueueForSecondTick([stuck, last]);
  startQueueWorker();
  await pollUntil({
    read: () => {
      return claimedAt.has(last.name);
    },
    done: Boolean,
  });
  expect(claimedAt.has(stuck.name)).toBe(false);
});
