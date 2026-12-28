import { db } from 'src/db';
import {
  drainQueue,
  enqueue,
  type Queue,
  registerQueue,
  startQueueWorker,
  stopQueueWorker,
} from 'src/lib/queue';

/** Its claim holds its transaction open long enough for a stop to begin. */
const slowClaim = {
  name: 'test_slow_claim',
  leaseTtlMs: () => {
    return 60_000;
  },
  attempts: 2,
  onInterrupted: 'fail',
  due: '(SELECT true FROM pg_sleep(0.3))',
} satisfies Queue;

const handle = jest.fn(async () => {});

registerQueue({
  queue: slowClaim,
  handle,
  retryDelayMs: () => {
    return 1000;
  },
  onFailed: async () => {},
  worker: {
    batch: () => {
      return 10;
    },
    intervalMs: 20,
    disabledEnv: 'TEST_SLOW_CLAIM_DISABLED',
  },
});

beforeEach(async () => {
  process.env.TEST_SLOW_CLAIM_DISABLED = 'true';
  startQueueWorker();
  await db.QueueItem.destroy({ where: {}, truncate: true });
});

afterEach(async () => {
  await stopQueueWorker({ timeoutMs: 1000 });
  delete process.env.TEST_SLOW_CLAIM_DISABLED;
});

test('past its timeout a stop waits for a claim in progress, which gives its items back unrun', async () => {
  const { id } = await enqueue({ queue: slowClaim, payload: { n: 1 } });
  const drained = drainQueue({ queue: slowClaim });
  expect(await stopQueueWorker({ timeoutMs: 1 })).toBe(0);
  expect(await db.QueueItem.findByPk(id as string)).toMatchObject({
    attempts: 1,
    claimedAt: null,
    failures: 0,
  });
  expect(await drained).toBe(0);
  expect(handle).not.toHaveBeenCalled();
});
