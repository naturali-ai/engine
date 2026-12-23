import type { AuthUser } from '../Context';
import type { db } from '../db';
import {
  type GenerateSessionResponseFn,
  triggerOrReturnMessage,
} from './sessionMessageHelpers';
import { postponeDelayedTurn } from './sessionTurnQueue';
import type { WorkAuthority } from './workAuthority';

/**
 * Runs the turn a saved message starts, or postpones it by the session's
 * `message_delay_seconds`: each new message puts the pending turn off again,
 * so the model is called once no further message arrives.
 */
export const triggerOrScheduleGeneration = async (args: {
  session: InstanceType<(typeof db)['Session']>;
  agentId: number;
  sessionId: string;
  actorId?: string;
  savedContent: string | null;
  savedDocumentId: string | undefined;
  toolContext?: Record<string, string>;
  connectionNotice?: boolean;
  authority: WorkAuthority | null;
  authUser: AuthUser | undefined;
  generateFn: GenerateSessionResponseFn;
}) => {
  const { session, ...turn } = args;
  const delayMs = (session.messageDelaySeconds ?? 0) * 1000;
  if (delayMs > 0 && session.autoGenerate && !session.generatingAt) {
    await postponeDelayedTurn({
      ...turn,
      projectId: session.projectId,
      delayMs,
    });
    return {
      role: 'user' as const,
      content: args.savedContent,
      document_id: args.savedDocumentId,
    };
  }
  return triggerOrReturnMessage(args);
};
