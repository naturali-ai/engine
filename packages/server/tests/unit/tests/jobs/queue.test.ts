import { db } from 'src/db';
import {
  claimItems,
  completeItem,
  countItems,
  discardItems,
  drainQueue,
  enqueue,
  enqueueMany,
  HELD_UNTIL,
  heldItemCount,
  kickQueue,
  type Queue,
  type QueueItem,
  queueStats,
  registerQueue,
  releaseHeldItems,
  renewLease,
  retryItem,
  startEffect,
  startQueueWorker,
  stopQueueWorker,
  wakeItems,
} from 'src/lib/queue';

import { holdsThroughout, pollUntil } from '../../fixtures/poll';

const LEASE_TTL_MS = 60_000;
const RETRY_DELAY_MS = 30_000;

const later = (ms: number) => {
  return new Date(Date.now() + ms);
};

/** A promise and the function that settles it. */
const gate = () => {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

let handle: (args: { item: QueueItem }) => Promise<void>;
let onFailed: jest.Mock;
let leaseTtlMs = LEASE_TTL_MS;
let concurrency: number | undefined;

const lease = {
  leaseTtlMs: () => {
    return leaseTtlMs;
  },
};

/** Repeats an interrupted item, and gives up after two failures. */
const repeating = {
  ...lease,
  name: 'test_repeating',
  attempts: 2,
  onInterrupted: 'repeat',
} satisfies Queue;

/** Fails an interrupted item: its handler must not run twice. */
const once = {
  ...lease,
  name: 'test_once',
  attempts: 5,
  onInterrupted: 'fail',
} satisfies Queue;

const unlimited = {
  ...lease,
  name: 'test_unlimited',
  attempts: 'unlimited',
  onInterrupted: 'repeat',
} satisfies Queue;

/** One key's items take a slot each; key 0 has two slots, any other one. */
const capped = {
  ...lease,
  name: 'test_capped',
  attempts: 2,
  onInterrupted: 'repeat',
  cap: {
    key: `(t."payload" ->> 'key')::integer`,
    limit: `CASE (t."payload" ->> 'key')::integer WHEN 0 THEN 2 ELSE 1 END`,
    slot: 't."public_id"',
    lock: 'projectConcurrency',
  },
} satisfies Queue;

const consumer = {
  handle: (args: { item: QueueItem }) => {
    return handle(args);
  },
  retryDelayMs: () => {
    return RETRY_DELAY_MS;
  },
  worker: {
    batch: () => {
      return 10;
    },
    concurrency: () => {
      return concurrency;
    },
    intervalMs: 20,
    disabledEnv: 'TEST_QUEUE_DISABLED',
  },
};

const lastHandler = (args: { item: QueueItem; error: { code: string } }) => {
  return onFailed(args);
};

registerQueue({
  ...consumer,
  queue: repeating,
  onFailed: lastHandler,
  failedPayload: ({ n }) => {
    return { n };
  },
  isFinal: (error) => {
    return error instanceof Error && error.message === 'final';
  },
});
registerQueue({ ...consumer, queue: once, onFailed: lastHandler });
registerQueue({ ...consumer, queue: unlimited });
registerQueue({ ...consumer, queue: capped, onFailed: lastHandler });

const rowOf = async (id: string | null) => {
  return db.QueueItem.findByPk(id as string);
};

const add = (
  args: { n?: number; queue?: Queue } & Partial<
    Parameters<typeof enqueue>[0]
  > = {}
) => {
  const { n = 1, queue = repeating, ...rest } = args;
  return enqueue({ queue, payload: { n }, ...rest });
};

const numbers = (items: QueueItem[]) => {
  return items.map((item) => {
    return item.payload.n;
  });
};

const claim = (args: { now?: Date; limit?: number; queue?: Queue }) => {
  return claimItems({ queue: repeating, limit: 10, ...args });
};

/** Lets this process claim after a stop, with the test queues' ticks off. */
const allowClaims = () => {
  process.env.TEST_QUEUE_DISABLED = 'true';
  startQueueWorker();
  delete process.env.TEST_QUEUE_DISABLED;
};

const startTicking = async () => {
  await stopQueueWorker({ timeoutMs: 0 });
  startQueueWorker();
};

beforeEach(async () => {
  allowClaims();
  await db.QueueItem.destroy({ where: {}, truncate: true });
  handle = async () => {};
  onFailed = jest.fn(async () => {});
  leaseTtlMs = LEASE_TTL_MS;
  concurrency = undefined;
});

afterEach(async () => {
  await stopQueueWorker({ timeoutMs: 1000 });
});

describe('registerQueue', () => {
  test('refuses a second queue of the same name', () => {
    expect(() => {
      return registerQueue({ ...consumer, queue: unlimited });
    }).toThrow(/already registered/);
  });

  test('a queue nothing registered is not drained', async () => {
    await expect(
      drainQueue({ queue: { ...unlimited, name: 'test_unregistered' } })
    ).rejects.toThrow(/not registered/);
  });
});

describe('enqueue', () => {
  test('an item commits with the transaction it is given', async () => {
    await expect(
      db.sequelize.transaction(async (transaction) => {
        await add({ transaction, thread: 'a' });
        await add({ transaction });
        throw new Error('rolled back');
      })
    ).rejects.toThrow('rolled back');
    expect(await claim({})).toEqual([]);

    await db.sequelize.transaction(async (transaction) => {
      await add({ transaction, thread: 'a' });
      expect(await claim({})).toEqual([]);
    });
    expect(await claim({})).toHaveLength(1);
  });

  test('a dedupe key is taken until its item is done or failed', async () => {
    const first = await add({ dedupeKey: 'k' });
    expect(first.id).not.toBeNull();
    expect((await add({ dedupeKey: 'k' })).id).toBeNull();
    expect((await add({ dedupeKey: 'k', queue: unlimited })).id).not.toBeNull();

    await drainQueue({ queue: repeating });
    expect((await add({ dedupeKey: 'k' })).id).not.toBeNull();
  });

  test('an item is not due before availableAt', async () => {
    await add({ availableAt: later(60_000) });
    expect(await claim({})).toEqual([]);
    expect(await claim({ now: later(61_000) })).toHaveLength(1);
  });

  test('held items wait until their group is released', async () => {
    await enqueueMany({
      queue: repeating,
      items: [
        { payload: { n: 1 }, group: 'g', availableAt: HELD_UNTIL },
        { payload: { n: 2 }, group: 'other', availableAt: HELD_UNTIL },
      ],
    });
    expect(await claim({ now: later(1e9) })).toEqual([]);

    expect(await releaseHeldItems({ queue: repeating, group: 'g' })).toBe(1);
    expect(numbers(await claim({}))).toEqual([1]);
  });

  test('waiting items of a group are woken, a held or failed one left alone', async () => {
    await add({ n: 1, group: 'g' });
    const [held] = await claim({});
    await add({ n: 2, group: 'g', availableAt: HELD_UNTIL });
    await add({ n: 3, group: 'g', availableAt: later(60_000) });
    await add({ n: 4, group: 'other', availableAt: later(60_000) });

    expect(await wakeItems({ queue: repeating, group: 'g' })).toBe(2);
    expect(numbers(await claim({ now: later(1000) }))).toEqual([2, 3]);
    expect((await rowOf(held.id))?.claimedAt).not.toBeNull();
  });

  test('a group is counted and discarded within its queue', async () => {
    await add({ group: 'g' });
    await add({ group: 'g', queue: unlimited });
    expect(await countItems({ queue: repeating, group: 'g' })).toBe(1);

    expect(await discardItems({ queue: repeating, groups: ['g'] })).toBe(1);
    expect(await countItems({ queue: repeating, group: 'g' })).toBe(0);
    expect(await countItems({ queue: unlimited, group: 'g' })).toBe(1);
  });
});

describe('claim and lease', () => {
  test('two workers partition the due items', async () => {
    await enqueueMany({
      queue: repeating,
      items: Array.from({ length: 12 }, (_, n) => {
        return { payload: { n } };
      }),
    });
    const [a, b] = await Promise.all([
      claim({ limit: 12 }),
      claim({ limit: 12 }),
    ]);
    expect(
      numbers([...a, ...b]).sort((x, y) => {
        return Number(x) - Number(y);
      })
    ).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  test('a queue claims its own items only', async () => {
    await add({ queue: unlimited });
    expect(await claim({})).toEqual([]);
  });

  test('a lapsed lease hands the item over, and its first holder settles nothing', async () => {
    await add();
    const [dead] = await claim({});
    expect(await claim({})).toEqual([]);

    const [alive] = await claim({ now: later(LEASE_TTL_MS + 1000) });
    expect(alive.id).toBe(dead.id);
    expect(alive.attempts).toBe(2);

    expect(await completeItem({ item: dead })).toBe(false);
    expect(await renewLease({ queue: repeating, item: dead })).toBe(false);
    expect(await retryItem({ item: dead, availableAt: later(0) })).toBe(false);
    expect((await rowOf(alive.id))?.claimedAt).not.toBeNull();

    expect(await completeItem({ item: alive })).toBe(true);
    expect(await rowOf(alive.id)).toBeNull();
  });

  test('the lease is renewed while the handler runs', async () => {
    leaseTtlMs = 300;
    const work = gate();
    handle = () => {
      return work.opened;
    };
    const { id } = await add();
    const draining = drainQueue({ queue: repeating });
    const first = await pollUntil({
      read: async () => {
        return (await rowOf(id))?.leaseExpiresAt?.getTime() ?? 0;
      },
      done: (at) => {
        return at > 0;
      },
    });
    await pollUntil({
      read: async () => {
        return (await rowOf(id))?.leaseExpiresAt?.getTime() ?? 0;
      },
      done: (at) => {
        return at >= first + 300;
      },
    });
    expect(await claim({})).toEqual([]);
    work.open();
    expect(await draining).toBe(1);
    expect(await rowOf(id)).toBeNull();
  });

  test('a worker that lost its item neither completes nor fails it', async () => {
    const work = gate();
    handle = async () => {
      await work.opened;
    };
    const { id } = await add();
    const draining = drainQueue({ queue: repeating });
    await pollUntil({
      read: () => {
        return rowOf(id);
      },
      done: (row) => {
        return row?.attempts === 1;
      },
    });
    const [taken] = await claim({ now: later(LEASE_TTL_MS + 1000) });
    work.open();
    await draining;
    expect((await rowOf(id))?.attempts).toBe(taken.attempts);
  });
});

describe('a cap', () => {
  /** `count` due items of `key`, after every item already enqueued. */
  const addKey = (args: { key: number; count: number }) => {
    return enqueueMany({
      queue: capped,
      items: Array.from({ length: args.count }, () => {
        return { payload: { key: args.key } };
      }),
    });
  };

  const claimKeys = async (args: { limit: number }) => {
    const items = await claim({ queue: capped, ...args });
    return items.map((item) => {
      return item.payload.key;
    });
  };

  test('a key with no slot left does not hold back the others', async () => {
    await addKey({ key: 1, count: 8 });
    expect(await claimKeys({ limit: 1 })).toEqual([1]);
    await addKey({ key: 2, count: 1 });

    expect(await claimKeys({ limit: 3 })).toEqual([2]);
  });

  test('a claim that fills keys goes on to the ones with a slot', async () => {
    await addKey({ key: 1, count: 8 });
    await addKey({ key: 2, count: 8 });
    await addKey({ key: 0, count: 8 });

    expect(await claimKeys({ limit: 3 })).toEqual([1, 2, 0]);
    expect(await claimKeys({ limit: 3 })).toEqual([0]);
    expect(await claimKeys({ limit: 3 })).toEqual([]);
  });

  test('concurrent claims never exceed it, and none waits on another for good', async () => {
    await addKey({ key: 2, count: 6 });
    await addKey({ key: 1, count: 6 });
    await addKey({ key: 0, count: 6 });
    const claims = await Promise.all(
      Array.from({ length: 6 }, () => {
        return claimKeys({ limit: 4 });
      })
    );
    const claimed = claims.flat();
    for (const [key, slots] of [
      [0, 2],
      [1, 1],
      [2, 1],
    ]) {
      expect(
        claimed.filter((value) => {
          return value === key;
        }).length
      ).toBeLessThanOrEqual(slots);
    }
  });

  test('what a claim took is returned when it cannot go on', async () => {
    await addKey({ key: 1, count: 4 });
    await addKey({ key: 2, count: 1 });
    let passes = 0;
    const failing = {
      ...capped,
      leaseTtlMs: () => {
        passes += 1;
        if (passes > 1) throw new Error('second pass down');
        return LEASE_TTL_MS;
      },
    };
    const items = await claim({ queue: failing, limit: 2 });
    expect(passes).toBe(2);
    expect(items).toHaveLength(1);
    expect(items[0].payload.key).toBe(1);
  });

  test('a failed item gives its slot back', async () => {
    handle = async () => {
      throw new Error('boom');
    };
    await addKey({ key: 1, count: 1 });
    await drainQueue({ queue: capped });
    await drainQueue({ queue: capped, now: later(RETRY_DELAY_MS + 1000) });
    expect(onFailed).toHaveBeenCalledTimes(1);

    await addKey({ key: 1, count: 1 });
    expect(await claimKeys({ limit: 1 })).toEqual([1]);
  });
});

describe('a renewal while the handler runs', () => {
  const leaseOf = async (id: string | null) => {
    return (await rowOf(id))?.leaseExpiresAt?.getTime() ?? 0;
  };

  /** An item whose handler runs until `work` opens, its lease 300 ms. */
  const startSlow = async () => {
    leaseTtlMs = 300;
    const work = gate();
    handle = () => {
      return work.opened;
    };
    const { id } = await add();
    const draining = drainQueue({ queue: repeating });
    const claimedUntil = await pollUntil({
      read: () => {
        return leaseOf(id);
      },
      done: (at) => {
        return at > 0;
      },
    });
    return { id, work, draining, claimedUntil };
  };

  test('that fails is tried again at the next beat', async () => {
    const { id, work, draining, claimedUntil } = await startSlow();
    const renewals = jest
      .spyOn(db.QueueItem, 'update')
      .mockRejectedValueOnce(new Error('database unavailable'));
    await pollUntil({
      read: () => {
        return renewals.mock.calls.length;
      },
      done: (beats) => {
        return beats >= 2;
      },
    });
    renewals.mockRestore();
    await pollUntil({
      read: () => {
        return leaseOf(id);
      },
      done: (at) => {
        return at > claimedUntil;
      },
    });
    work.open();
    await draining;
    expect(await rowOf(id)).toBeNull();
  });

  test('stops once another worker took the item, leaving that lease alone', async () => {
    const { id, work, draining } = await startSlow();
    leaseTtlMs = LEASE_TTL_MS;
    const [taken] = await claim({ now: later(LEASE_TTL_MS) });
    expect(taken.id).toBe(id);
    const takenUntil = await leaseOf(id);
    await holdsThroughout({
      read: () => {
        return leaseOf(id);
      },
      check: (at) => {
        expect(at).toBe(takenUntil);
      },
    });
    work.open();
    await draining;
    expect((await rowOf(id))?.attempts).toBe(taken.attempts);
  });
});

describe('attempts', () => {
  test('a failure waits its delay, and the second one runs the last handler', async () => {
    handle = async () => {
      throw new Error('boom');
    };
    const { id } = await add();

    await drainQueue({ queue: repeating });
    expect(onFailed).not.toHaveBeenCalled();
    expect(await rowOf(id)).toMatchObject({
      failures: 1,
      claimedAt: null,
      failedAt: null,
      error: { code: 'INTERNAL_ERROR' },
    });
    expect(await drainQueue({ queue: repeating })).toBe(0);

    expect(
      await drainQueue({ queue: repeating, now: later(RETRY_DELAY_MS + 1000) })
    ).toBe(1);
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(onFailed.mock.calls[0][0]).toMatchObject({
      item: { id, effectStarted: false },
      error: { code: 'INTERNAL_ERROR' },
    });
    const failed = await rowOf(id);
    expect(failed?.failures).toBe(2);
    expect(failed?.failedAt).not.toBeNull();
    expect(await claim({ now: later(1e9) })).toEqual([]);
  });

  test('an error its consumer calls final ends the item at its first failure', async () => {
    handle = async () => {
      throw new Error('final');
    };
    const { id } = await add();
    await drainQueue({ queue: repeating });
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(onFailed.mock.calls[0][0].item.effectStarted).toBe(false);
    expect((await rowOf(id))?.failedAt).not.toBeNull();
  });

  test('a last handler that throws runs again, and the handler does not', async () => {
    let handled = 0;
    handle = async () => {
      handled += 1;
      throw new Error('boom');
    };
    onFailed.mockRejectedValueOnce(new Error('last handler down'));
    const { id } = await add();
    for (const ms of [0, 40_000, 80_000]) {
      await drainQueue({ queue: repeating, now: later(ms) });
    }
    expect(handled).toBe(2);
    expect(onFailed).toHaveBeenCalledTimes(2);
    expect((await rowOf(id))?.failedAt).not.toBeNull();
  });

  test('an unlimited queue never gives an item up', async () => {
    handle = async () => {
      throw new Error('boom');
    };
    const { id } = await add({ queue: unlimited });
    for (const ms of [0, 40_000, 80_000]) {
      expect(await drainQueue({ queue: unlimited, now: later(ms) })).toBe(1);
    }
    expect(await rowOf(id)).toMatchObject({ failures: 3, failedAt: null });
  });

  test('an interrupted item is repeated where the queue says so', async () => {
    const seen: unknown[] = [];
    handle = async ({ item }) => {
      seen.push(item.payload.n);
    };
    await add({ n: 7 });
    await claim({});
    await drainQueue({ queue: repeating, now: later(LEASE_TTL_MS + 1000) });
    expect(seen).toEqual([7]);
    expect(onFailed).not.toHaveBeenCalled();
  });

  test('an interruption counts as a failed attempt', async () => {
    const { id } = await add();
    await claim({});
    await claim({ now: later(LEASE_TTL_MS + 1000) });
    await drainQueue({ queue: repeating, now: later(3 * LEASE_TTL_MS) });
    expect(onFailed.mock.calls[0][0].error.code).toBe('INTERRUPTED');
    expect((await rowOf(id))?.failedAt).not.toBeNull();
  });

  test('an interrupted item is failed, unrun, where the queue says so', async () => {
    const handled = jest.fn(async () => {});
    handle = handled;
    const { id } = await add({ queue: once });
    await claim({ queue: once });
    await drainQueue({ queue: once, now: later(LEASE_TTL_MS + 1000) });
    expect(handled).not.toHaveBeenCalled();
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect((await rowOf(id))?.failedAt).not.toBeNull();
  });
});

describe('an effect that must not repeat', () => {
  const REPEATED = LEASE_TTL_MS + 1000;

  test('an item interrupted after its effect started is failed, unrun', async () => {
    const handled = jest.fn(async () => {});
    handle = handled;
    const { id } = await add();
    const [item] = await claim({});
    await startEffect({ queue: repeating, item });

    await drainQueue({ queue: repeating, now: later(REPEATED) });
    expect(handled).not.toHaveBeenCalled();
    expect(onFailed.mock.calls[0][0]).toMatchObject({
      item: { effectStarted: true },
      error: { code: 'INTERRUPTED' },
    });
    expect(await rowOf(id)).toMatchObject({ failures: 2 });
    expect((await rowOf(id))?.failedAt).not.toBeNull();
  });

  test('its last handler runs again if it throws, the handler never', async () => {
    const handled = jest.fn(async () => {});
    handle = handled;
    onFailed.mockRejectedValueOnce(new Error('last handler down'));
    await add();
    const [item] = await claim({});
    await startEffect({ queue: repeating, item });
    for (const ms of [REPEATED, 2 * REPEATED]) {
      await drainQueue({ queue: repeating, now: later(ms) });
    }
    expect(handled).not.toHaveBeenCalled();
    expect(onFailed).toHaveBeenCalledTimes(2);
  });

  test('an item that throws after its effect started is not retried', async () => {
    handle = async ({ item }) => {
      await startEffect({ queue: repeating, item });
      throw new Error('boom');
    };
    const { id } = await add();
    await drainQueue({ queue: repeating });
    expect(onFailed.mock.calls[0][0]).toMatchObject({
      item: { effectStarted: true },
      error: { code: 'INTERNAL_ERROR' },
    });
    expect((await rowOf(id))?.failedAt).not.toBeNull();
  });

  test('the mark is per item: one interrupted before its effect runs again', async () => {
    const seen: unknown[] = [];
    handle = async ({ item }) => {
      seen.push(item.payload.n);
    };
    await add({ n: 1 });
    await add({ n: 2 });
    const [first] = await claim({});
    await startEffect({ queue: repeating, item: first });
    await drainQueue({ queue: repeating, now: later(REPEATED) });
    expect(seen).toEqual([2]);
  });

  test('an item keeps from there on what the handler says of its payload', async () => {
    const { id } = await add({ payload: { n: 1, secret: 's' } });
    const [item] = await claim({});
    await startEffect({ queue: repeating, item, payload: { n: 1 } });
    expect((await rowOf(id))?.payload).toEqual({ n: 1 });
  });

  test('a holder that lost its item starts no effect', async () => {
    const { id } = await add();
    const [dead] = await claim({});
    await claim({ now: later(REPEATED) });
    await expect(startEffect({ queue: repeating, item: dead })).rejects.toThrow(
      /another worker/
    );
    expect((await rowOf(id))?.effectStartedAt).toBeNull();
  });

  test('a stop past its timeout leaves it to its lease', async () => {
    const work = gate();
    const started = gate();
    handle = async ({ item }) => {
      await startEffect({ queue: repeating, item });
      started.open();
      await work.opened;
    };
    const { id } = await add();
    const draining = drainQueue({ queue: repeating });
    await started.opened;
    expect(await stopQueueWorker({ timeoutMs: 1 })).toBe(1);
    expect((await rowOf(id))?.claimedAt).not.toBeNull();
    work.open();
    await draining;
  });

  test('a failed item keeps what its queue says of the payload', async () => {
    handle = async ({ item }) => {
      await startEffect({ queue: repeating, item });
      throw new Error('boom');
    };
    const { id } = await add({ payload: { n: 1, secret: 's' } });
    await drainQueue({ queue: repeating });
    expect(onFailed.mock.calls[0][0].item.payload.secret).toBe('s');
    expect((await rowOf(id))?.payload).toEqual({ n: 1 });
  });
});

describe('threads', () => {
  const addThread = async () => {
    await add({ n: 1, thread: 'a' });
    await add({ n: 2, thread: 'a' });
    await add({ n: 3, thread: 'b' });
  };

  test('one item of a thread at a time, other threads in parallel', async () => {
    await addThread();
    const [x, y] = await Promise.all([claim({}), claim({})]);
    const held = [...x, ...y];
    expect(numbers(held).sort()).toEqual([1, 3]);

    await completeItem({
      item: held.find((item) => {
        return item.payload.n === 1;
      }) as QueueItem,
    });
    expect(numbers(await claim({}))).toEqual([2]);
  });

  test('a retry keeps its place, holding back only its own thread', async () => {
    await addThread();
    const [first] = await claim({ limit: 1 });
    expect(first.payload.n).toBe(1);
    await retryItem({ item: first, availableAt: later(RETRY_DELAY_MS) });

    expect(numbers(await claim({}))).toEqual([3]);
    expect(numbers(await claim({ now: later(RETRY_DELAY_MS + 1000) }))).toEqual(
      [1]
    );
  });

  test('items of several threads enqueued together keep each order', async () => {
    await enqueueMany({
      queue: repeating,
      items: [
        { payload: { n: 1 }, thread: 'a' },
        { payload: { n: 2 }, thread: 'b' },
        { payload: { n: 3 }, thread: 'a' },
        { payload: { n: 4 }, thread: 'b' },
      ],
    });
    const heads = await claim({});
    expect(numbers(heads)).toEqual([1, 2]);
    for (const item of heads) await completeItem({ item });
    expect(numbers(await claim({}))).toEqual([3, 4]);
  });

  test('a delayed item holds back the ones enqueued after it', async () => {
    await add({ n: 1, thread: 'a', availableAt: later(60_000) });
    await add({ n: 2, thread: 'a' });
    expect(await claim({})).toEqual([]);
  });

  test('a failed item lets the thread go on', async () => {
    handle = async ({ item }) => {
      if (item.payload.n === 1) throw new Error('boom');
    };
    await addThread();
    await drainQueue({ queue: repeating });
    await drainQueue({ queue: repeating, now: later(RETRY_DELAY_MS + 1000) });
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(numbers(await claim({}))).toEqual([2]);
  });

  test('a thread is ordered by commit: a later enqueue waits for an open one', async () => {
    const open = gate();
    const inserted = gate();
    const first = db.sequelize.transaction(async (transaction) => {
      await add({ n: 1, thread: 'a', transaction });
      inserted.open();
      await open.opened;
    });
    await inserted.opened;
    let secondDone = false;
    const second = add({ n: 2, thread: 'a' }).then(() => {
      secondDone = true;
    });
    await add({ n: 3, thread: 'b' });
    expect(secondDone).toBe(false);
    expect(numbers(await claim({}))).toEqual([3]);

    open.open();
    await Promise.all([first, second]);
    expect(numbers(await claim({}))).toEqual([1]);
  });

  test('ids past 32 bits are claimed in order and completed', async () => {
    await db.sequelize.query(`SELECT setval('queue_items_id_seq', 2147483645)`);
    const thread = 'past-32-bits';
    await enqueueMany({
      queue: repeating,
      items: [1, 2, 3].map((n) => {
        return { payload: { n }, thread };
      }),
    });

    const claimed: Array<{ id: string; n: unknown }> = [];
    for (let left = 3; left > 0; left -= 1) {
      const [item, ...others] = await claim({});
      expect(others).toEqual([]);
      claimed.push({ id: item.id, n: item.payload.n });
      expect(await completeItem({ item })).toBe(true);
    }

    expect(claimed).toEqual([
      { id: '2147483646', n: 1 },
      { id: '2147483647', n: 2 },
      { id: '2147483648', n: 3 },
    ]);
    expect(await db.QueueItem.count({ where: { thread } })).toBe(0);
  });

  test('two workers run a thread in order, one item at a time', async () => {
    const seen: unknown[] = [];
    let running = 0;
    let most = 0;
    let failOnce = true;
    let round = 0;
    handle = async ({ item }) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      running -= 1;
      if (item.payload.n === 3 && failOnce) {
        failOnce = false;
        throw new Error('boom');
      }
      seen.push(item.payload.n);
    };
    await enqueueMany({
      queue: repeating,
      items: [1, 2, 3, 4, 5].map((n) => {
        return { payload: { n }, thread: 'a' };
      }),
    });
    await pollUntil({
      read: async () => {
        // One clock for both: apart by a lease, each would find the other's
        // live claim lapsed.
        round += 1;
        const now = later(round * (RETRY_DELAY_MS + 1000));
        await Promise.all([
          drainQueue({ queue: repeating, now }),
          drainQueue({ queue: repeating, now }),
        ]);
        return seen.length;
      },
      done: (count) => {
        return count === 5;
      },
    });
    expect(seen).toEqual([1, 2, 3, 4, 5]);
    expect(most).toBe(1);
  });
});

describe('the worker', () => {
  test('one worker drives every registered queue, and a thread without waiting for the tick', async () => {
    const seen: unknown[] = [];
    handle = async ({ item }) => {
      seen.push(item.payload.n);
    };
    await add({ n: 1, thread: 'a' });
    await add({ n: 2, thread: 'a' });
    await add({ n: 3, queue: unlimited });
    await startTicking();
    startQueueWorker();
    await pollUntil({
      read: () => {
        return seen.length;
      },
      done: (count) => {
        return count === 3;
      },
    });
    expect(seen.indexOf(1)).toBeLessThan(seen.indexOf(2));
  });

  test('a kick drains at once, unless the queue is disabled here', async () => {
    const seen: unknown[] = [];
    handle = async ({ item }) => {
      seen.push(item.payload.n);
    };
    await add();
    process.env.TEST_QUEUE_DISABLED = 'true';
    try {
      kickQueue({ queue: repeating });
    } finally {
      delete process.env.TEST_QUEUE_DISABLED;
    }
    expect(await claim({ now: new Date(0) })).toEqual([]);
    expect(seen).toEqual([]);

    kickQueue({ queue: repeating });
    await pollUntil({
      read: () => {
        return seen.length;
      },
      done: (count) => {
        return count === 1;
      },
    });
  });

  test('a kick finding every slot reserved by a claim that read before it is not lost', async () => {
    concurrency = 1;
    const read = gate();
    const goOn = gate();
    const query = db.sequelize.query.bind(db.sequelize);
    let held = false;
    const spy = jest
      .spyOn(db.sequelize, 'query')
      .mockImplementation(async (...args: Parameters<typeof query>) => {
        const result = await query(...args);
        if (!held && String(args[0]).includes('SKIP LOCKED')) {
          held = true;
          read.open();
          await goOn.opened;
        }
        return result;
      });
    try {
      kickQueue({ queue: repeating });
      await read.opened;
      await add();
      kickQueue({ queue: repeating });
      goOn.open();

      await pollUntil({
        read: () => {
          return db.QueueItem.count({ where: { queue: repeating.name } });
        },
        done: (pending) => {
          return pending === 0;
        },
      });
    } finally {
      spy.mockRestore();
    }
  });

  test('kicks that overlap on an empty queue come to rest', async () => {
    const query = jest.spyOn(db.sequelize, 'query');
    const claims = () => {
      return query.mock.calls.filter(([, options]) => {
        return Object(options?.replacements).queue === repeating.name;
      }).length;
    };
    try {
      for (let kick = 0; kick < 5; kick += 1) kickQueue({ queue: repeating });
      let before = -1;
      await pollUntil({
        read: async () => {
          const settled = claims() === before && before > 0;
          before = claims();
          return settled;
        },
        done: (settled) => {
          return settled;
        },
      });
      expect(claims()).toBeLessThanOrEqual(10);
    } finally {
      query.mockRestore();
    }
  });

  test('concurrent drains share the concurrency cap', async () => {
    concurrency = 2;
    const work = gate();
    handle = () => {
      return work.opened;
    };
    for (let n = 0; n < 5; n += 1) await add({ n });
    const drains = [
      drainQueue({ queue: repeating }),
      drainQueue({ queue: repeating }),
    ];
    await pollUntil({
      read: () => {
        return db.QueueItem.count({ where: { attempts: 1 } });
      },
      done: (count) => {
        return count === 2;
      },
    });
    work.open();
    expect((await Promise.all(drains)).sort()).toEqual([0, 2]);
  });

  test('a graceful stop waits for what is running and claims nothing more', async () => {
    const work = gate();
    handle = () => {
      return work.opened;
    };
    const { id } = await add();
    const draining = drainQueue({ queue: repeating });
    await pollUntil({
      read: () => {
        return rowOf(id);
      },
      done: (row) => {
        return row?.attempts === 1;
      },
    });
    const stopping = stopQueueWorker({ timeoutMs: 10_000 });
    await add({ n: 2 });
    expect(await drainQueue({ queue: repeating })).toBe(0);
    work.open();
    expect(await stopping).toBe(0);
    await draining;
    expect(await rowOf(id)).toBeNull();
    expect(numbers(await claim({}))).toEqual([2]);
  });

  test('past its timeout a stop releases what may be repeated, at no cost in attempts', async () => {
    await startTicking();
    const work = gate();
    handle = () => {
      return work.opened;
    };
    const { id } = await add();
    const kept = await add({ queue: once });
    await pollUntil({
      // The claim commits before this process holds what it took.
      read: () => {
        const repeated = heldItemCount({ queue: repeating });
        return repeated + heldItemCount({ queue: once });
      },
      done: (count) => {
        return count === 2;
      },
    });
    expect(await stopQueueWorker({ timeoutMs: 1 })).toBe(2);
    expect(await rowOf(id)).toMatchObject({ claimedAt: null, failures: 0 });
    expect((await rowOf(kept.id))?.claimedAt).not.toBeNull();

    const [again] = await claim({});
    work.open();
    expect(again.id).toBe(id);
  });
});

describe('queueStats', () => {
  test('reports depth, oldest age and failures of every registered queue', async () => {
    handle = async () => {
      throw new Error('boom');
    };
    await add();
    await drainQueue({ queue: repeating });
    await drainQueue({ queue: repeating, now: later(RETRY_DELAY_MS + 1000) });
    await add();
    await claim({});
    await add();
    await add({ availableAt: later(60_000) });

    const stats = await queueStats({ now: later(10_000) });
    const of = (name: string) => {
      return stats.find((row) => {
        return row.queue === name;
      });
    };
    expect(of('test_repeating')).toMatchObject({
      waiting: 1,
      running: 1,
      failed: 1,
    });
    expect(of('test_repeating')?.oldestWaitingSeconds).toBeGreaterThanOrEqual(
      9
    );
    expect(of('test_unlimited')).toEqual({
      queue: 'test_unlimited',
      waiting: 0,
      running: 0,
      oldestWaitingSeconds: null,
      failed: 0,
    });
  });
});
