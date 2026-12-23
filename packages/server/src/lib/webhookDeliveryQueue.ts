/**
 * What a webhook delivery keeps on the internal queue (`lib/queue`): one item,
 * from the write of its row until it is completed or failed. What sends it is
 * in `webhookDispatcher.ts`.
 *
 * The item holds the delivery's id alone. The payload, the attempts and what
 * the endpoint answered are the row's; the secret is the webhook's.
 */
import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { enqueueMany, kickQueue, type Queue, type QueueItem } from './queue';

const NAME = 'webhook_deliveries';

const LEASE_TTL_MS = 60_000;

/** Requests one webhook has open at once, over every process. */
const SENDS_PER_WEBHOOK = 10;

/**
 * Unlimited: the row counts the attempts that reached the endpoint and ends the
 * delivery at their cap, so an interrupted send costs it none.
 *
 * Items are grouped by webhook, and a group is capped, so an endpoint that does
 * not answer keeps no more than its share of a worker.
 */
export const webhookDeliveryQueue = {
  name: NAME,
  attempts: 'unlimited',
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return LEASE_TTL_MS;
  },
  cap: {
    // A `CASE`, so the cast never meets another queue's group.
    key: `(CASE WHEN t."queue" = '${NAME}' THEN t."group_key"::integer END)`,
    limit: String(SENDS_PER_WEBHOOK),
    slot: 't."id"::text',
    lock: 'webhookSends',
  },
} satisfies Queue;

export type WebhookDeliveryRow = InstanceType<(typeof db)['WebhookDelivery']>;

/**
 * Enqueues the deliveries; a no-op for one that holds an item. Each is a thread
 * of its own, never its webhook: deliveries have no order among them, and one
 * waiting for an answer or a retry holds back no other.
 */
export const enqueueDeliveries = async (args: {
  deliveries: WebhookDeliveryRow[];
  transaction?: Transaction;
}): Promise<void> => {
  await enqueueMany({
    queue: webhookDeliveryQueue,
    items: args.deliveries.map((delivery) => {
      const id = String(delivery.id);
      return {
        payload: { delivery_id: delivery.id as number },
        group: String(delivery.webhookId),
        thread: id,
        dedupeKey: id,
        availableAt: delivery.nextAttemptAt ?? undefined,
      };
    }),
    transaction: args.transaction,
  });
};

/**
 * The one write of a delivery's row, together with its item: neither exists
 * without the other (`tests/harness/webhookDeliveries.test.mjs`).
 */
export const createQueuedDelivery = async (args: {
  webhookId: number;
  eventType: string;
  payload: object;
  /** Null on a redelivery, which repeats another row. */
  eventId: string | null;
}): Promise<WebhookDeliveryRow> => {
  return db.sequelize.transaction(async (transaction) => {
    const delivery = await db.WebhookDelivery.create(
      { ...args, status: 'queued', attempts: 0, nextAttemptAt: new Date() },
      { transaction }
    );
    await enqueueDeliveries({ deliveries: [delivery], transaction });
    return delivery;
  });
};

/** The delivery an item names; null once it is settled or deleted. */
export const findQueuedDelivery = async (
  item: QueueItem
): Promise<WebhookDeliveryRow | null> => {
  return db.WebhookDelivery.findOne({
    where: { id: Number(item.payload.delivery_id), status: 'queued' },
  });
};

/** Sends what is due now rather than at the next tick; call it once committed. */
export const kickDeliveries = (): void => {
  kickQueue({ queue: webhookDeliveryQueue });
};
