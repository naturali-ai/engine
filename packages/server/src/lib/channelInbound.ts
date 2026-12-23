import createDebug from 'debug';

import { db } from '../db';
import type { RawInbound } from './channelDefinition';
import { inboundQueue } from './channelQueueNames';
import type { ChannelRow } from './channelRecords';
import type { Transaction } from './dbTransaction';
import { enqueue, kickQueue } from './queue';

/**
 * How a message enters the shared flow, whatever its kind, and the promise it
 * then holds: an accepted event is answered, deliberately left unanswered, or
 * failed and announced, whatever happens to the process.
 *
 * 1. {@link acceptInbound}, which `channelWebhook.ts` and `channelSocketSession.ts` call, stores the verified event and queues it in one
 *    commit, before the provider is told it arrived.
 * 2. `channelRouting.ts` parses it, decides what answers it, and queues its
 *    turn in its conversation's order.
 * 3. `channelTurns.ts` runs the turn, one at a time per conversation. The reply
 *    commits with its delivery and the event's outcome (`channelTurnAnswer.ts`).
 * 4. `channelDeliveries.ts` posts it, and alone calls a kind's `post`.
 *
 * Each step runs on the internal queue: one a dead worker left is claimed again
 * when its lease lapses, and its row says what is already done.
 */

const log = createDebug('naturali-engine:channel-flow');

/**
 * Stores one verified event and queues it, in the order of its key. Once this
 * resolves the event may be acknowledged; an event already stored changes
 * nothing.
 */
export const acceptInbound = async (args: {
  channel: Pick<ChannelRow, 'id' | 'publicId'>;
  event: RawInbound;
}): Promise<void> => {
  const { channel, event } = args;
  if (!event.dedupeKey) {
    throw new Error('a channel event with no key cannot be told from another');
  }
  const accepted = await db.sequelize.transaction(
    async (transaction: Transaction) => {
      const [row] = await db.ChannelInbound.bulkCreate(
        [
          {
            channelId: channel.id as number,
            dedupeKey: event.dedupeKey,
            raw: event.raw,
          },
        ],
        { ignoreDuplicates: true, transaction }
      );
      const id = row.id as number | null;
      if (id === null) return false;
      await enqueue({
        queue: inboundQueue,
        payload: { inbound_id: id },
        thread: `${channel.id}:${event.orderKey}`,
        transaction,
      });
      return true;
    }
  );
  log('acceptInbound: channel=%s new=%s', channel.publicId, accepted);
  if (accepted) kickQueue({ queue: inboundQueue });
};
