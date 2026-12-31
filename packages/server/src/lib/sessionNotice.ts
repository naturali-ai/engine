import type { db } from '../db';
import { notFound } from '../errors';
import type { CreateGenerationArgs } from './agentGeneration';
import type { QueuedNotice } from './agentNotice';
import { addConversationNotice } from './conversationMessages';
import {
  findSessionAcceptingMessages,
  generateSessionResponse,
} from './sessionOperations';
import { stableDigest } from './stableDigest';
import type { WorkAuthority } from './workAuthority';

/**
 * Writes a notice of the engine's own into the session's conversation and runs
 * the one turn that answers it, whatever the session's `auto_generate` and
 * message delay say.
 */
export const sendSessionNotice = async (args: {
  agentId: number;
  sessionId: string;
  notice: QueuedNotice;
  toolContext?: Record<string, string>;
  // See `generateSessionResponse`.
  authority: WorkAuthority | null;
  initiatorGenerationId?: string | null;
  // Saves the notice once, however often the send is repeated.
  idempotencyKey?: string;
  onRecorded?: CreateGenerationArgs['onRecorded'];
  // See `CreateGenerationArgs.channelTurn`.
  channelTurn?: boolean;
}) => {
  const session = await findSessionAcceptingMessages({
    agentId: args.agentId,
    sessionId: args.sessionId,
  });
  const conversation = session.conversation as InstanceType<
    (typeof db)['Conversation']
  >;
  const written = await addConversationNotice({
    conversationId: conversation.publicId,
    notice: args.notice,
    idempotencyKey: args.idempotencyKey,
    idempotencyDigest: args.idempotencyKey
      ? stableDigest({
          message: args.notice.text,
          toolContext: args.toolContext,
        })
      : undefined,
  });
  if (!written) {
    throw notFound({ noun: 'Conversation', id: conversation.publicId });
  }
  if (!('idempotent' in written)) {
    await session.update({ lastActivityAt: new Date() });
  }

  return generateSessionResponse({
    agentId: args.agentId,
    sessionId: args.sessionId,
    toolContext: args.toolContext,
    authority: args.authority,
    authUser: undefined,
    initiatorGenerationId: args.initiatorGenerationId,
    onRecorded: args.onRecorded,
    channelTurn: args.channelTurn,
  });
};
