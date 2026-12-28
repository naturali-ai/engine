import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { eraseConversations, eraseOauthConnections } from './actorErasure';
import { findActorAsNamed } from './actorResolution';
import { lockActors, moveActorRows, stampSignpost } from './actorUnionMoves';
import {
  actorUnions,
  readUnion,
  storedUnion,
  type UnionItem,
} from './actorUnionQueue';
import type { Transaction } from './dbTransaction';
import {
  doublingRetryDelayMs,
  holdsClaimFrom,
  type QueueItem,
  registerQueue,
  retryItem,
  saveProgress,
} from './queue';

/**
 * What follows a union (`lib/actorUnion.ts`): the actor that went is emptied
 * of what is not kept and of what work already running still writes on it.
 * Each run does all of it, so one interrupted anywhere is repeated whole.
 */

const log = createDebug('naturali-engine:actorUnion');

const RUN_EVERY_MS = 60_000;

/** Longer than a request may take, for one in flight as the union committed. */
export const SETTLE_MS = 10 * 60_000;

/** How far two processes' clocks may differ. */
const CLOCK_SKEW_MS = 60_000;

const databaseNow = async (): Promise<Date> => {
  const [rows] = await db.sequelize.query('SELECT now()');
  const [{ now }] = rows as { now: Date }[];
  return new Date(now);
};

/**
 * Whether nothing in memory can still name the actor. Work read from storage
 * after `since` reads where its id leads; only work claimed, or a turn
 * started, before then holds the id it read.
 */
const isSettled = async (args: {
  since: Date;
  projectId: number;
}): Promise<boolean> => {
  const { since, projectId } = args;
  const now = await databaseNow();
  if (now.getTime() - since.getTime() < SETTLE_MS) return false;
  const at = new Date(since.getTime() + CLOCK_SKEW_MS);
  if (await holdsClaimFrom({ at })) return false;
  const running = await db.Generation.count({
    where: {
      projectId,
      status: 'running',
      leaseToken: { [Op.ne]: null },
      startedAt: { [Op.lte]: at },
    },
  });
  return running === 0;
};

type LateRows = { actor: string; shape: UnionItem['shape'] };

/**
 * One pass, unless the actor it was to move to was joined into another before
 * both were locked: `false`, with nothing written.
 */
const passLateRows = async (
  args: LateRows & { transaction: Transaction }
): Promise<boolean> => {
  const { actor, shape, transaction } = args;
  const read = () => {
    return findActorAsNamed({ id: actor, transaction });
  };
  const from = await read();
  const into =
    from?.mergedIntoId &&
    (await db.Actor.findByPk(from.mergedIntoId, {
      attributes: ['id', 'publicId'],
      transaction,
    }));
  // Gone with the actor it led to.
  if (!from || !into) return true;
  await lockActors({ publicIds: [actor, into.publicId], transaction });
  const locked = await read();
  if (locked?.mergedIntoId !== into.id) return false;
  const move = {
    from: { id: from.id as number, publicId: actor },
    into: { id: into.id as number, publicId: into.publicId },
    transaction,
  };
  await moveActorRows({ ...move, shape });
  await stampSignpost(move);
  return true;
};

/** The same moves as the union, for what was written on the row since. */
const moveLateRows = async (args: LateRows): Promise<void> => {
  let passed = false;
  while (!passed) {
    passed = await db.sequelize.transaction((transaction: Transaction) => {
      return passLateRows({ ...args, transaction });
    });
  }
};

const handleUnion = async ({ item }: { item: QueueItem }): Promise<void> => {
  const union = readUnion(item.payload);
  const actor = await findActorAsNamed({ id: union.actor });
  // Gone with the actor it led to.
  if (!actor?.mergedIntoId) return;
  const since = union.since ?? (await databaseNow());
  const payload = storedUnion({ ...union, since });
  if (!union.since) await saveProgress({ item, payload });

  // Read first: what it finds settled wrote before the pass below.
  const settled = await isSettled({ since, projectId: actor.projectId });
  await moveLateRows({ actor: union.actor, shape: union.shape });
  const actorDbId = actor.id as number;
  if (union.shape === 'chat') {
    await eraseConversations({
      actorDbId,
      sparing: settled ? 'none' : 'answering',
    });
  }
  // Under `accounts`, those of a client the staying actor has one of.
  await eraseOauthConnections({ actorDbId });
  log('handleUnion: actor=%s settled=%s', union.actor, settled);
  if (settled) return;
  await retryItem({
    item,
    availableAt: new Date(Date.now() + RUN_EVERY_MS),
    payload,
  });
};

registerQueue({
  queue: actorUnions,
  handle: handleUnion,
  retryDelayMs: doublingRetryDelayMs,
  worker: {
    batch: () => {
      return 10;
    },
    intervalMs: 5000,
    intervalEnv: 'ACTOR_UNION_WORKER_INTERVAL_MS',
    disabledEnv: 'ACTOR_UNION_WORKER_DISABLED',
  },
});
