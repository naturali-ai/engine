import { db } from '../db';
import { readChannelIn } from './channels';
import type { Transaction } from './dbTransaction';
import type { NaturaliEngineEventTypeFor } from './naturaliEngineEvents';
import { emitLoadedRecordEvent } from './recordEvents';
import type { StoredError } from './storedError';

type MessageFacts = {
  surface: string;
  /** `null` for a message whose action keeps no address. */
  address_id: string | null;
  /** `null` for an action that keeps no dialogue. */
  session_id: string | null;
  /** The provider's id of the message received, or of the one answered. */
  message_id: string | null;
};

/**
 * What each channel event carries beside the channel. A message event names the
 * message and holds no word of it: reading a channel is not reading its
 * conversations.
 */
export type ChannelEventFacts = {
  'channels.created': Record<string, never>;
  'channels.message_received': MessageFacts;
  'channels.turn_refused': Omit<MessageFacts, 'surface'> & {
    /** `null` for an event its kind could not read. */
    surface: string | null;
    /** Its `code` is the refusal's own, a deployment's registered one included. */
    error: StoredError;
  };
  'channels.delivery_failed': MessageFacts & {
    attempts: number | null;
    error: StoredError;
  };
};

/** Emits a channel event carrying the channel as `GET` answers it. */
export const emitChannelEvent = <
  T extends NaturaliEngineEventTypeFor<'channel'>,
>(args: {
  type: T;
  channel: InstanceType<(typeof db)['Channel']>;
  facts: ChannelEventFacts[T];
  /** The write that records what the event announces. */
  transaction: Transaction;
}): Promise<void> => {
  const { channel, transaction } = args;
  const { publicId, projectId } = channel;
  return emitLoadedRecordEvent({
    transaction,
    type: args.type,
    projectId,
    resourceType: 'channel',
    resourceId: publicId,
    load: () => {
      return readChannelIn({ row: channel, transaction });
    },
    facts: args.facts,
    place: () => {
      return {};
    },
  });
};

/** Announces a channel once its provider is set up, in a write of its own. */
export const emitChannelCreated = (args: {
  channel: InstanceType<(typeof db)['Channel']>;
}): Promise<void> => {
  return db.sequelize.transaction((transaction) => {
    return emitChannelEvent({
      type: 'channels.created',
      channel: args.channel,
      facts: {},
      transaction,
    });
  });
};
