import { createHash } from 'node:crypto';

import {
  generatePublicId,
  PUBLIC_ID_PREFIXES,
} from '@naturali/engine-postgresdb';
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../../db';
import { lockForTransaction } from '../advisoryLocks';
import type { Transaction } from '../dbTransaction';
import type { EnqueuedItem, Queue } from './types';

const log = createDebug('naturali-engine:queue');

/** The `availableAt` of an item that waits for {@link releaseHeldItems}. */
export const HELD_UNTIL = new Date('9999-12-31T00:00:00.000Z');

const threadLockId = (args: { queue: string; thread: string }): number => {
  return createHash('sha256')
    .update(`${args.queue}\0${args.thread}`)
    .digest()
    .readInt32BE(0);
};

/**
 * Held to the end of the transaction, so within a thread ids are assigned in
 * commit order: without it a claim could run an item whose predecessor is
 * inserted but not yet visible.
 */
const lockThreads = async (args: {
  queue: Queue;
  items: EnqueuedItem[];
  transaction: Transaction;
}): Promise<void> => {
  const ids = new Set<number>();
  for (const { thread } of args.items) {
    if (thread !== undefined) {
      ids.add(threadLockId({ queue: args.queue.name, thread }));
    }
  }
  const ascending = [...ids].sort((a, b) => {
    return a - b;
  });
  for (const id of ascending) {
    await lockForTransaction({
      sequelize: db.sequelize,
      transaction: args.transaction,
      namespace: 'queueThread',
      id,
    });
  }
};

type EnqueueManyArgs = {
  queue: Queue;
  items: EnqueuedItem[];
  /** The items commit with it, and are not claimable before. */
  transaction?: Transaction;
};

const insertItems = async (
  args: EnqueueManyArgs
): Promise<Array<number | null>> => {
  const { queue, items, transaction } = args;
  if (transaction) await lockThreads({ queue, items, transaction });
  const now = new Date();
  const rows = await db.QueueItem.bulkCreate(
    items.map((item) => {
      return {
        // `bulkCreate` skips the `beforeValidate` hook that would mint it.
        publicId: generatePublicId(PUBLIC_ID_PREFIXES.queueItem),
        queue: queue.name,
        thread: item.thread ?? null,
        groupKey: item.group ?? null,
        dedupeKey: item.dedupeKey ?? null,
        payload: item.payload,
        availableAt: item.availableAt ?? now,
      };
    }),
    { ignoreDuplicates: true, transaction }
  );
  return rows.map((row) => {
    return (row.id as number | null) ?? null;
  });
};

/** A thread's lock needs a transaction: the caller's, or one of its own. */
const insertCommitted = async (
  args: EnqueueManyArgs
): Promise<Array<number | null>> => {
  log('enqueue: queue=%s items=%d', args.queue.name, args.items.length);
  const threaded = args.items.some((item) => {
    return item.thread !== undefined;
  });
  if (args.transaction || !threaded) return insertItems(args);
  return db.sequelize.transaction((transaction) => {
    return insertItems({ ...args, transaction });
  });
};

/** Enqueues items together, in the order given. */
export const enqueueMany = async (args: EnqueueManyArgs): Promise<void> => {
  await insertCommitted(args);
};

/**
 * Enqueues one item. `id` is null when its dedupe key is taken. The enqueue of
 * a thread waits for any other of the same thread to commit.
 */
export const enqueue = async (
  args: EnqueuedItem & { queue: Queue; transaction?: Transaction }
): Promise<{ id: number | null }> => {
  const { queue, transaction, ...item } = args;
  const [id] = await insertCommitted({ queue, items: [item], transaction });
  return { id };
};

/**
 * Enqueues one item in place of those of its group no worker holds. The
 * thread's lock is taken first, so of two replacing at once the later stands.
 */
export const replaceItem = async (
  args: EnqueuedItem & { queue: Queue; group: string; thread: string }
): Promise<void> => {
  const { queue, ...item } = args;
  await db.sequelize.transaction(async (transaction) => {
    await lockThreads({ queue, items: [item], transaction });
    await db.QueueItem.destroy({
      where: {
        queue: queue.name,
        groupKey: item.group,
        claimedAt: null,
        failedAt: null,
      },
      transaction,
    });
    await insertItems({ queue, items: [item], transaction });
  });
  log('replaceItem: queue=%s', queue.name);
};

/** Makes due the group's items enqueued with {@link HELD_UNTIL}. */
export const releaseHeldItems = async (args: {
  queue: Queue;
  group: string;
  transaction?: Transaction;
}): Promise<number> => {
  const [released] = await db.QueueItem.update(
    { availableAt: new Date() },
    {
      where: {
        queue: args.queue.name,
        groupKey: args.group,
        availableAt: HELD_UNTIL,
      },
      transaction: args.transaction,
    }
  );
  log('releaseHeldItems: queue=%s released=%d', args.queue.name, released);
  return released;
};

/**
 * Makes due the group's items waiting for a later `availableAt`, whatever they
 * wait for: a result, a deadline or their next attempt.
 */
export const wakeItems = async (args: {
  queue: Queue;
  group: string;
  transaction?: Transaction;
}): Promise<number> => {
  const now = new Date();
  const [woken] = await db.QueueItem.update(
    { availableAt: now },
    {
      where: {
        queue: args.queue.name,
        groupKey: args.group,
        claimedAt: null,
        failedAt: null,
        availableAt: { [Op.gt]: now },
      },
      transaction: args.transaction,
    }
  );
  log('wakeItems: queue=%s woken=%d', args.queue.name, woken);
  return woken;
};

/** The group's items neither done nor failed. */
export const countItems = async (args: {
  queue: Queue;
  group: string;
}): Promise<number> => {
  return db.QueueItem.count({
    where: { queue: args.queue.name, groupKey: args.group, failedAt: null },
  });
};

/**
 * Drops the groups' items, failed ones included: their module has settled or
 * deleted what they belong to. A running one goes on, and settles nothing.
 */
export const discardItems = async (args: {
  queue: Queue;
  groups: string[];
  transaction?: Transaction;
}): Promise<number> => {
  const discarded = await db.QueueItem.destroy({
    where: { queue: args.queue.name, groupKey: args.groups },
    transaction: args.transaction,
  });
  log('discardItems: queue=%s discarded=%d', args.queue.name, discarded);
  return discarded;
};
