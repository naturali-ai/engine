import createDebug from 'debug';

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

/**
 * Commits what answers a message and announces it, unless another event already
 * reported the message: a provider may tell of one twice, under two event ids.
 */
export const acceptOnce = async (args: {
  row: InboundRow;
  message: InboundMessage;
  addressId: string | null;
  sessionId: string | null;
  /** Whether it was this call that wrote the answer. */
  answer: () => Promise<boolean>;
}): Promise<void> => {
  const { addressId, message, row, sessionId } = args;
  const { channel } = row;
  try {
    if (!(await args.answer())) return;
    await emitMessageReceived({ channel, message, addressId, sessionId });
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
