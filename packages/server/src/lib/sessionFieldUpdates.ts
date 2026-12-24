import type { db } from '../db';
import { systemTagsUpdate } from './systemTags';
import type { SystemTags } from './tags';

/**
 * The plain optional-field assignments `updateSession` applies verbatim, and
 * the operator's system tags.
 */
export const applySessionFieldUpdates = (args: {
  session: InstanceType<(typeof db)['Session']>;
  name?: string | null;
  status?: string;
  autoGenerate?: boolean;
  inactivityTtlSeconds?: number;
  messageDelaySeconds?: number | null;
  maxContextMessages?: number | null;
  systemTags?: SystemTags;
}): void => {
  const { session } = args;
  if (args.name !== undefined) session.name = args.name;
  if (args.status !== undefined) session.status = args.status;
  if (args.autoGenerate !== undefined) session.autoGenerate = args.autoGenerate;
  if (args.inactivityTtlSeconds !== undefined) {
    session.inactivityTtlSeconds = args.inactivityTtlSeconds;
  }
  if (args.messageDelaySeconds !== undefined) {
    session.messageDelaySeconds = args.messageDelaySeconds;
  }
  if (args.maxContextMessages !== undefined) {
    session.maxContextMessages = args.maxContextMessages;
  }
  Object.assign(
    session,
    systemTagsUpdate({ current: session.systemTags, incoming: args.systemTags })
  );
};
