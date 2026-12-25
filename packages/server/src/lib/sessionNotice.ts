import type { db } from '../db';
import { notFound } from '../errors';
import type { CreateGenerationArgs } from './agentGeneration';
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
  message: string;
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
  const notice = await addConversationNotice({
    conversationId: conversation.publicId,
    message: args.message,
    idempotencyKey: args.idempotencyKey,
    idempotencyDigest: args.idempotencyKey
      ? stableDigest({ message: args.message, toolContext: args.toolContext })
      : undefined,
  });
  if (!notice) {
    throw notFound({ noun: 'Conversation', id: conversation.publicId });
  }
  if (!('idempotent' in notice)) {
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
