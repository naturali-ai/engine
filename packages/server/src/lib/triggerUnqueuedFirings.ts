/**
 * Takes over the open firings with no item on the internal queue: the ones a
 * process of the previous release wrote. An `event` one holds a lease; any
 * other names no holder, so it is judged by its age.
 */
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { countItems } from './queue';
import type { Sweep } from './scheduler';
import { enqueueFiring, triggerFirings } from './triggerFiringQueue';
import { settleFiring } from './triggerFirings';

const log = createDebug('naturali-engine:triggers');

/** A firing its writer has not started past it was never started. */
const START_GRACE_MS = 60_000;

/** Past it, no process of the previous release runs one. */
const ABANDONED_AFTER_MS = 60 * 60 * 1000;

type FiringRow = InstanceType<(typeof db)['TriggerFiring']>;

/** Hands the firing to the queue, unless its holder settled or renewed it. */
const handOver = async (firing: FiringRow): Promise<boolean> => {
  return db.sequelize.transaction(async (transaction) => {
    const [taken] = await db.TriggerFiring.update(
      { status: 'queued', leaseExpiresAt: null },
      {
        where: {
          id: firing.id as number,
          status: firing.status,
          leaseExpiresAt: firing.leaseExpiresAt,
        },
        transaction,
      }
    );
    if (taken === 0) return false;
    await enqueueFiring({ firingId: firing.publicId, transaction });
    return true;
  });
};

const abandon = async (firing: FiringRow): Promise<boolean> => {
  await settleFiring({
    firing,
    outcome: {
      error: {
        code: 'TRIGGER_FIRING_ABANDONED',
        message:
          'The process running the firing stopped before a result was recorded: its target may or may not have started, and it was not started again.',
        meta: { attempts: firing.attempts },
      },
    },
  });
  return true;
};

/** A manual firing is not run late: its caller's `tool_context` is lost. */
const RUNS_LATE = ['schedule', 'webhook'];

const takeOver = async (args: {
  firing: FiringRow;
  now: Date;
}): Promise<boolean> => {
  const { firing, now } = args;
  if (firing.leaseExpiresAt) {
    return firing.attempts < triggerFirings.attempts
      ? handOver(firing)
      : abandon(firing);
  }
  const held = await countItems({
    queue: triggerFirings,
    group: firing.publicId,
  });
  if (held > 0) return false;
  if (firing.createdAt.getTime() < now.getTime() - ABANDONED_AFTER_MS) {
    return abandon(firing);
  }
  return firing.status === 'queued' && RUNS_LATE.includes(firing.source)
    ? handOver(firing)
    : false;
};

/** Queues or closes what the previous release left; answers how many. */
export const settleUnqueuedFirings: Sweep = async (args) => {
  const now = args?.now ?? new Date();
  const open = await db.TriggerFiring.findAll({
    where: {
      status: ['queued', 'running'],
      [Op.or]: [
        { leaseExpiresAt: { [Op.lt]: now } },
        {
          leaseExpiresAt: null,
          createdAt: { [Op.lt]: new Date(now.getTime() - START_GRACE_MS) },
        },
      ],
    },
    attributes: [
      'id',
      'publicId',
      'source',
      'status',
      'attempts',
      'leaseExpiresAt',
      'createdAt',
    ],
  });
  let taken = 0;
  for (const firing of open) {
    if (await takeOver({ firing, now })) taken += 1;
  }
  if (taken > 0) log('settleUnqueuedFirings: taken=%d', taken);
  return taken;
};
