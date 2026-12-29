import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { purgeApprovalQuestions } from './channelApprovalReply';
import { purgeChannelLinks } from './channelLinks';
import { purgeUnlinkQuestions } from './channelUnlinking';
import { createScheduler } from './scheduler';

const log = createDebug('naturali-engine:channel-flow');

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long a settled event's key turns a redelivery of it away. */
const KEPT_DAYS = 30;

/**
 * Deletes what was settled over 30 days ago: the keys of events and the
 * outcomes of answers. One still pending is never deleted.
 */
export const purgeSettledChannelRecords = async (args?: {
  now?: Date;
}): Promise<number> => {
  const now = args?.now ?? new Date();
  const where = {
    status: { [Op.ne]: 'pending' },
    updatedAt: { [Op.lt]: new Date(now.getTime() - KEPT_DAYS * DAY_MS) },
  };
  const events = await db.ChannelInbound.destroy({ where });
  const answers = await db.ChannelDelivery.destroy({ where });
  log('purgeSettledChannelRecords: events=%d answers=%d', events, answers);
  return events + answers;
};

const scheduler = createScheduler({
  log,
  defaultIntervalMs: DAY_MS,
  disabledEnvVar: 'CHANNEL_WORKER_DISABLED',
  sweeps: [
    purgeSettledChannelRecords,
    purgeChannelLinks,
    purgeUnlinkQuestions,
    purgeApprovalQuestions,
  ],
});

export const startChannelRetentionScheduler = scheduler.start;
