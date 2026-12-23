import { db } from '../db';
import type { InboundMessage } from './channelDefinition';
import { emitChannelEvent } from './channelEvents';
import type { InboundRow } from './channelTurnRecord';
import { turnOf } from './channelTurnRecord';
import type { Transaction } from './dbTransaction';
import type { StoredError } from './storedError';

/** The public id of the session a conversation answers in. */
export const sessionIdOf = async (
  sessionDbId: number | null | undefined,
  transaction?: Transaction
): Promise<string | null> => {
  if (!sessionDbId) return null;
  const session = await db.Session.findByPk(sessionDbId, {
    attributes: ['publicId'],
    transaction,
  });
  return session?.publicId ?? null;
};

/** Announces a message the channel answers, before anything runs. */
export const emitMessageReceived = (args: {
  channel: InboundRow['channel'];
  message: InboundMessage;
  addressId: string | null;
  sessionId: string | null;
  transaction: Transaction;
}): Promise<void> => {
  return emitChannelEvent({
    transaction: args.transaction,
    type: 'channels.message_received',
    channel: args.channel,
    facts: {
      surface: args.message.surface,
      address_id: args.addressId,
      session_id: args.sessionId,
      message_id: args.message.messageId,
    },
  });
};

const surfaceOf = (row: InboundRow): string | null => {
  const turn = turnOf(row);
  return turn?.type === 'message'
    ? turn.message.surface
    : (row.channelConversation?.surface ?? null);
};

const messageOf = (row: InboundRow): string | null => {
  const turn = turnOf(row);
  return turn?.type === 'message'
    ? turn.message.messageId
    : (row.channelConversation?.lastMessageId ?? null);
};

/** Announces an accepted message that starts no turn, and why. */
export const emitTurnRefused = async (args: {
  row: InboundRow;
  error: StoredError;
  transaction: Transaction;
}): Promise<void> => {
  const { transaction } = args;
  const { address, channel, channelConversation } = args.row;
  await emitChannelEvent({
    transaction,
    type: 'channels.turn_refused',
    channel,
    facts: {
      surface: surfaceOf(args.row),
      address_id: address?.publicId ?? null,
      session_id: await sessionIdOf(
        channelConversation?.sessionId,
        transaction
      ),
      message_id: messageOf(args.row),
      error: args.error,
    },
  });
};
