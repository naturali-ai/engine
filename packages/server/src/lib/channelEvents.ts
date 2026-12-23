import type { db } from '../db';
import { getChannel } from './channels';
import type { NaturaliEngineEventTypeFor } from './naturaliEngineEvents';
import { emitLoadedRecordEvent } from './recordEvents';
import type { StoredError } from './storedError';

type MessageFacts = {
  surface: string;
  address_id: string;
  /** `null` for an action that keeps no dialogue. */
  session_id: string | null;
  /** The provider's id of the message received, or of the one answered. */
  message_id: string;
};

/**
 * What each channel event carries beside the channel. It names the message and
 * holds no word of it: reading a channel is not reading its conversations.
 */
export type ChannelEventFacts = {
  'channels.message_received': MessageFacts;
  'channels.delivery_failed': MessageFacts & {
    attempts: number;
    error: StoredError;
  };
};

/** Emits a channel event carrying the channel as `GET` answers it. */
export const emitChannelEvent = <
  T extends NaturaliEngineEventTypeFor<'channel'>,
>(args: {
  type: T;
  channel: Pick<InstanceType<(typeof db)['Channel']>, 'publicId' | 'projectId'>;
  facts: ChannelEventFacts[T];
}): Promise<void> => {
  const { publicId, projectId } = args.channel;
  return emitLoadedRecordEvent({
    type: args.type,
    projectId,
    resourceType: 'channel',
    resourceId: publicId,
    load: () => {
      return getChannel({ id: publicId });
    },
    facts: args.facts,
    place: () => {
      return {};
    },
  });
};
