/**
 * Queues the deliveries a process running the previous release wrote, which
 * hold no item, while this one deploys. It only enqueues; the queue sends.
 */
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { createScheduler, type Sweep } from './scheduler';
import { enqueueDeliveries, kickDeliveries } from './webhookDeliveryQueue';

const log = createDebug('naturali-engine:webhooks');

const BATCH = 100;

/**
 * How long a due delivery goes untouched before it is taken for one no process
 * is sending: the previous release writes the row as it starts each attempt,
 * and holds it no longer than this.
 */
const UNTOUCHED_MS = 60_000;

/**
 * Where the next sweep reads on from. An overdue delivery may hold an item, its
 * webhook's sends all taken, so a sweep that always read the first ones could
 * stop short of one that holds none.
 */
let after = 0;

/** Answers how many it read; one that holds an item is left as it is. */
export const queueUnqueuedDeliveries: Sweep = async (args) => {
  const now = args?.now ?? new Date();
  const untouched = { [Op.lte]: new Date(now.getTime() - UNTOUCHED_MS) };
  const deliveries = await db.WebhookDelivery.findAll({
    where: {
      id: { [Op.gt]: after },
      status: 'queued',
      updatedAt: untouched,
      [Op.or]: [{ nextAttemptAt: null }, { nextAttemptAt: untouched }],
    },
    attributes: ['id', 'webhookId', 'nextAttemptAt'],
    order: [['id', 'ASC']],
    limit: BATCH,
  });
  after =
    deliveries.length < BATCH
      ? 0
      : (deliveries[deliveries.length - 1].id as number);
  if (deliveries.length === 0) return 0;
  await enqueueDeliveries({ deliveries });
  log('queueUnqueuedDeliveries: read=%d', deliveries.length);
  kickDeliveries();
  return deliveries.length;
};

const scheduler = createScheduler({
  log,
  defaultIntervalMs: 5_000,
  envVar: 'WEBHOOK_SCHEDULER_INTERVAL_MS',
  disabledEnvVar: 'WEBHOOK_SCHEDULER_DISABLED',
  sweeps: [queueUnqueuedDeliveries],
});

/** Starts the sweep. Called once from `server.ts`. */
export const startWebhookScheduler = scheduler.start;
