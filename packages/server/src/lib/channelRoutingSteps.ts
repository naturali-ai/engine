import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { type InboundReason, settleInbound } from './channelAnswers';
import type {
  ChannelDefinition,
  ChannelSurface,
  ChannelTarget,
  ConnectedChannel,
  InboundMessage,
} from './channelDefinition';
import { threadTitle } from './channelOneshot';
import { emitMessageReceived } from './channelTurnEvents';
import type { AddressRow, InboundRow } from './channelTurnRecord';
import type { Transaction } from './dbTransaction';
import { isUniqueViolationOf } from './uniqueViolation';

const log = createDebug('naturali-engine:channel-flow');

/** One message being routed: what it is and who the channel is to its kind. */
export type Routing = {
  row: InboundRow;
  definition: ChannelDefinition;
  connected: ConnectedChannel;
  surface: ChannelSurface;
  message: InboundMessage;
  address: AddressRow | null;
  identifier: string;
};

export const leaveUnanswered = async (args: {
  row: InboundRow;
  reason: InboundReason;
}): Promise<void> => {
  log('leaveUnanswered: inbound=%d', args.row.id);
  await settleInbound({
    ids: [args.row.id as number],
    outcome: { status: 'unanswered', reason: args.reason },
  });
};

/** What names a message once, whichever event reports it. */
export const messageColumns = (message: InboundMessage) => {
  return {
    messageId: message.messageId,
    messageKey: `${message.place}:${message.messageId}`,
  };
};

/** Whether another event reported the message and was already routed. */
export const isReportedBefore = async (args: {
  row: InboundRow;
  message: InboundMessage;
  transaction: Transaction;
}): Promise<boolean> => {
  const { message, row, transaction } = args;
  const { messageKey } = messageColumns(message);
  const reported = await db.ChannelInbound.count({
    where: {
      channelId: row.channelId,
      messageKey,
      id: { [Op.ne]: row.id as number },
    },
    transaction,
  });
  return reported > 0;
};

/**
 * Commits what answers a message, unless another event already reported the
 * message: a provider may tell of one twice, under two event ids.
 */
export const acceptOnce = async (args: {
  row: InboundRow;
  message: InboundMessage;
  addressId: string | null;
  sessionId: string | null;
  /** Writes the answer, and with `announce` the message's event in its commit. */
  answer: (
    announce: (transaction: Transaction) => Promise<void>
  ) => Promise<unknown>;
}): Promise<void> => {
  const { addressId, message, row, sessionId } = args;
  const { channel } = row;
  try {
    await args.answer((transaction) => {
      return emitMessageReceived({
        channel,
        message,
        addressId,
        sessionId,
        transaction,
      });
    });
  } catch (error) {
    const reported = isUniqueViolationOf({
      error,
      index: 'channel_inbound_channel_id_message_key_unique',
    });
    if (!reported) throw error;
    await leaveUnanswered({ row: args.row, reason: 'duplicate' });
  }
};

/** Where a message is answered: its thread, or one opened under it. */
export const openThread = (
  args: Routing & { title: string }
): ChannelTarget | Promise<ChannelTarget> => {
  const { message, surface } = args;
  if (surface.conversation.by === 'place') {
    return { place: message.place, thread: '' };
  }
  if (message.thread !== null) {
    return { place: message.place, thread: message.thread };
  }
  return surface.conversation.start({
    channel: args.connected,
    message,
    title: threadTitle(args.title),
  });
};
