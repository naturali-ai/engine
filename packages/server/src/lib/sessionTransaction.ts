import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { assertActorGroupMember, openingGroup } from './actorGroupContext';
import { findActor } from './actorResolution';
import type { Transaction } from './dbTransaction';
import {
  isClaimedBy,
  type SessionCreateIdempotency,
  sessionIdempotencyColumns,
} from './sessionCreateIdempotency';
import { emitSessionEvent } from './sessionEvents';
import { expireIfInactive } from './sessions';
import type { SystemTags } from './tags';

const log = createDebug('naturali-engine:sessions');

type SessionRow = InstanceType<(typeof db)['Session']>;
type AgentRow = InstanceType<(typeof db)['Agent']>;

export type SessionFields = {
  projectId: number;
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
};

/** Whose the session is, and the group its turns act in. */
export type SessionOpener = {
  actorId: string | null;
  /** The group the opening names, or carries over from a forked session. */
  actorGroupId: string | null;
  /** The group the opener's credential acts in (`openingGroup`); null for none. */
  credentialGroup: string | null;
};

const resolveActorId = async (args: { actorId: string; projectId: number }) => {
  const existingActor = await findActor({
    where: { publicId: args.actorId, projectId: args.projectId },
  });
  if (!existingActor) {
    throw new DomainError(
      'ACTOR_NOT_FOUND',
      `Actor '${args.actorId}' not found.`
    );
  }
  return existingActor.id;
};

/** A session's group is one its actor is a member of. */
const assertSessionGroup = async (args: {
  actorId: string | null;
  group: string | null;
}): Promise<void> => {
  if (!args.group) return;
  if (!args.actorId) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'actor_group_id needs actor_id: a session acts in a group as one of its members.',
      { field: 'actor_group_id' }
    );
  }
  await assertActorGroupMember({ group: args.group, actor: args.actorId });
};

const checkSingleSessionConflict = async (args: {
  agentId: number;
  actorId: number;
  claim: SessionCreateIdempotency | undefined;
  transaction: Transaction;
}) => {
  // Serializes concurrent openings for the same actor until the transaction
  // ends.
  await db.sequelize.query('SELECT pg_advisory_xact_lock(:agentId, :actorId)', {
    replacements: { agentId: args.agentId, actorId: args.actorId },
    transaction: args.transaction,
  });

  const conflictingSession = await db.Session.findOne({
    where: { agentId: args.agentId, actorId: args.actorId, status: 'open' },
    transaction: args.transaction,
  });

  // The request's own session, opened by a repeat of it, is no conflict: the
  // insert meets the unique index, and the key is replayed.
  if (
    !conflictingSession ||
    isClaimedBy({ session: conflictingSession, claim: args.claim })
  ) {
    return;
  }

  await expireIfInactive(conflictingSession);

  if (conflictingSession.status === 'open') {
    throw new DomainError(
      'SINGLE_SESSION_CONFLICT',
      'An open session already exists for this actor.',
      { session_id: conflictingSession.publicId }
    );
  }
};

/**
 * Written with the conversation it holds, which carries the session's actor,
 * so the session's turns and the memories drawn from them are that actor's.
 */
const createSessionWithConversation = async (args: {
  session: SessionFields & {
    agentId: number;
    actorId: number | null;
    actorGroupPublicId: string | null;
  };
  idempotency: SessionCreateIdempotency | undefined;
  conversationName: string | null;
  transaction: Transaction;
}): Promise<SessionRow> => {
  const { session, transaction } = args;
  log(
    'createSessionWithConversation: projectId=%d actorId=%s',
    session.projectId,
    session.actorId
  );
  const conversation = await db.Conversation.create(
    {
      projectId: session.projectId,
      name: args.conversationName,
      status: 'open',
      actorId: session.actorId,
    },
    { transaction }
  );

  return db.Session.create(
    {
      ...session,
      ...sessionIdempotencyColumns(args.idempotency),
      conversationId: conversation.id,
      status: 'open',
      lastActivityAt: null,
    },
    { transaction }
  );
};

/**
 * The one way a session comes to be, created or forked: its actor, its group
 * and the agent's one open session per actor are decided here.
 */
export const openSession = async (args: {
  agent: AgentRow;
  opener: SessionOpener;
  session: SessionFields;
  conversationName: string | null;
  idempotency?: SessionCreateIdempotency;
  /** What commits with the session, before its event is emitted. */
  onCreated?: (args: {
    session: SessionRow;
    transaction: Transaction;
  }) => Promise<void>;
}): Promise<SessionRow> => {
  const { agent, opener, session, idempotency } = args;
  const group = openingGroup(opener);
  const actorId = opener.actorId
    ? await resolveActorId({
        actorId: opener.actorId,
        projectId: session.projectId,
      })
    : null;
  await assertSessionGroup({ actorId: opener.actorId, group });

  return db.sequelize.transaction(async (transaction) => {
    if (agent.singleSessionPerActor && actorId) {
      await checkSingleSessionConflict({
        agentId: agent.id,
        actorId,
        claim: idempotency,
        transaction,
      });
    }
    const created = await createSessionWithConversation({
      session: {
        ...session,
        agentId: agent.id,
        actorId,
        actorGroupPublicId: group,
      },
      idempotency,
      conversationName: args.conversationName,
      transaction,
    });
    await args.onCreated?.({ session: created, transaction });
    await emitSessionEvent({
      type: 'sessions.created',
      session: created,
      transaction,
    });
    return created;
  });
};
