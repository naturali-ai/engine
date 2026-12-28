import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import {
  type SessionCreateIdempotency,
  sessionIdempotencyColumns,
} from './sessionCreateIdempotency';
import type { SystemTags } from './tags';

const log = createDebug('naturali-engine:sessions');

type SessionRow = InstanceType<(typeof db)['Session']>;

type SessionFields = {
  projectId: number;
  agentId: number;
  actorId: number | null;
  /** The group its turns act in; none on a session of no actor's. */
  actorGroupPublicId?: string | null;
  name: string | null;
  tags: Record<string, string> | null | undefined;
  autoGenerate: boolean;
  toolContext: Record<string, string> | null;
  inactivityTtlSeconds: number;
  messageDelaySeconds: number | null;
  maxContextMessages: number | null;
  systemTags?: SystemTags;
  forkedFromSessionId?: number;
  forkedFromPosition?: number | null;
} & Partial<ReturnType<typeof sessionIdempotencyColumns>>;

/**
 * The one way a session comes to be: with the conversation it holds, which
 * carries the session's actor, so the session's turns and the memories drawn
 * from them are that actor's.
 */
export const createSessionWithConversation = async (args: {
  session: SessionFields;
  conversationName: string | null;
  transaction: Transaction;
}): Promise<SessionRow> => {
  log(
    'createSessionWithConversation: projectId=%d actorId=%s',
    args.session.projectId,
    args.session.actorId
  );
  const conversation = await db.Conversation.create(
    {
      projectId: args.session.projectId,
      name: args.conversationName,
      status: 'open',
      actorId: args.session.actorId,
    },
    { transaction: args.transaction }
  );

  return db.Session.create(
    {
      ...args.session,
      conversationId: conversation.id,
      status: 'open',
      lastActivityAt: null,
    },
    { transaction: args.transaction }
  );
};

export const createSessionTransaction = async (args: {
  projectId: number;
  agentId: number;
  name?: string | null;
  tags?: Record<string, string>;
  existingActorId?: number | null;
  actorGroupId: string | null;
  autoGenerate?: boolean;
  toolContext?: Record<string, string> | null;
  inactivityTtlSeconds?: number;
  messageDelaySeconds?: number | null;
  maxContextMessages?: number | null;
  systemTags?: SystemTags;
  idempotency?: SessionCreateIdempotency;
  transaction: Transaction;
}): Promise<SessionRow> => {
  return createSessionWithConversation({
    conversationName: args.name ?? null,
    session: {
      projectId: args.projectId,
      agentId: args.agentId,
      actorId: args.existingActorId ?? null,
      actorGroupPublicId: args.actorGroupId,
      name: args.name ?? null,
      tags: args.tags,
      autoGenerate: args.autoGenerate ?? false,
      toolContext: args.toolContext ?? null,
      inactivityTtlSeconds: args.inactivityTtlSeconds ?? 0,
      messageDelaySeconds: args.messageDelaySeconds ?? null,
      maxContextMessages: args.maxContextMessages ?? null,
      ...(args.systemTags && { systemTags: args.systemTags }),
      ...sessionIdempotencyColumns(args.idempotency),
    },
    transaction: args.transaction,
  });
};
