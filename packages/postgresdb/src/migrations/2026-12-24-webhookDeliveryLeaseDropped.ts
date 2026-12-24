import { defineMigration } from '@ttoss/postgresdb';

import {
  dropIndexConcurrently,
  dropIndexStatement,
  existingIndexes,
} from './indexDrop';

const INDEX = 'webhook_deliveries_status_next_attempt_at_idx';

const LEASE_COLUMN = `
SELECT 1 FROM information_schema.columns
 WHERE table_schema = current_schema()
   AND table_name = 'webhook_deliveries'
   AND column_name = 'lease_expires_at'`;

/**
 * Pending deliveries no item names, as a release that sent them without the
 * queue left them, get the item `createQueuedDelivery` writes. The public id
 * is hex, a subset of the base62 alphabet `generatePublicId` draws from.
 */
const QUEUE_UNQUEUED = `
INSERT INTO queue_items
  (public_id, queue, thread, group_key, dedupe_key, payload, available_at,
   created_at, updated_at)
SELECT 'qitem_' || substr(md5(random()::text || d.id::text), 1, 16),
       'webhook_deliveries', d.id::text, d.webhook_id::text, d.id::text,
       json_build_object('delivery_id', d.id),
       COALESCE(d.next_attempt_at, now()), now(), now()
  FROM webhook_deliveries d
 WHERE d.status = 'queued'
   AND NOT EXISTS (
     SELECT 1 FROM queue_items q
      WHERE q.queue = 'webhook_deliveries'
        AND q.dedupe_key = d.id::text
        AND q.failed_at IS NULL);`;

/**
 * The deliveries' own lease and the index of the sweep for those no queue item
 * names. Every release that can serve beside this one sends deliveries on the
 * queue and names neither.
 */
export const webhookDeliveryLeaseDropped = defineMigration({
  name: '2026-12-24-webhook-delivery-lease-dropped',
  description:
    'Queues the pending webhook deliveries that hold no queue item, drops webhook_deliveries.lease_expires_at, then drops the index webhook_deliveries_status_next_attempt_at_idx without blocking writes.',
  isApplied: async (context) => {
    const column = await context.select({ sql: LEASE_COLUMN });
    const index = await existingIndexes({ context, names: [INDEX] });
    return column.length === 0 && index.size === 0;
  },
  up: async (context) => {
    if ((await context.select({ sql: LEASE_COLUMN })).length > 0) {
      context.say('queueing unqueued deliveries, dropping lease_expires_at');
      // One string: the items and the drop land together.
      await context.run({
        sql: [
          QUEUE_UNQUEUED,
          'ALTER TABLE webhook_deliveries DROP COLUMN IF EXISTS lease_expires_at;',
        ].join('\n'),
      });
    }
    if ((await existingIndexes({ context, names: [INDEX] })).size === 0) return;
    if (context.dryRun) {
      context.say(`would run ${dropIndexStatement(INDEX)}`);
      return;
    }
    const failure = await dropIndexConcurrently({ context, name: INDEX });
    context.say(
      failure
        ? `kept ${INDEX}: ${failure}. Run by hand: ${dropIndexStatement(INDEX)}`
        : `dropped ${INDEX}`
    );
  },
});
