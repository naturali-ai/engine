import { db } from '../db';
import { DomainError } from '../errors';
import { assertActorGroupMember, openingGroup } from './actorGroupContext';
import { findActor } from './actorResolution';
import type { Transaction } from './dbTransaction';
import { sessions } from './sessionAccessor';
import {
  claimSessionKey,
  isClaimedBy,
  type SessionCreateIdempotency,
} from './sessionCreateIdempotency';
import { emitSessionEvent } from './sessionEvents';
import { mapSession } from './sessionMapper';
import { expireIfInactive } from './sessions';
import { createSessionTransaction } from './sessionTransaction';
import type { SystemTags } from './tags';
import { acceptStoredToolContext } from './toolContextCarrier';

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

const checkSingleSessionConflict = async (args: {
  agentId: number;
  actorId: number;
  claim: SessionCreateIdempotency | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  transaction: any;
}) => {
  // Acquire a transaction-scoped advisory lock keyed on (agentId, actorId) to
  // serialize concurrent createSession calls for the same actor. The lock is
  // released automatically when the transaction commits or rolls back.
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

type CreateSessionArgs = {
  projectId: number;
  agentId: number;
  name?: string | null;
  tags?: Record<string, string>;
  actorId?: string | null;
  /** The group the create names for the session's turns to act in. */
  actorGroupId?: string | null;
  /** The group its opener's credential acts in (`openingGroup`); null for none. */
  credentialGroup: string | null;
  autoGenerate?: boolean;
  toolContext?: Record<string, string> | null;
  inactivityTtlSeconds?: number;
  messageDelaySeconds?: number | null;
  maxContextMessages?: number | null;
  /** The engine's own, or the operator's (`readBodySystemTags`). */
  systemTags?: SystemTags;
  /** What commits with the session: the row that names it. */
  onCreated?: (args: {
    sessionDbId: number;
    transaction: Transaction;
  }) => Promise<void>;
  /**
   * Set when the request carried a deduplication key: a repeat of it answers
   * the session the key opened, as it is now, flagged `idempotent`.
   */
  idempotency?: SessionCreateIdempotency;
};

/** A session's group is one its actor is a member of. */
const assertSessionGroup = async (args: {
  actorId?: string | null;
  actorGroupId?: string | null;
}): Promise<void> => {
  if (!args.actorGroupId) return;
  if (!args.actorId) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'actor_group_id needs actor_id: a session acts in a group as one of its members.',
      { field: 'actor_group_id' }
    );
  }
  await assertActorGroupMember({
    group: args.actorGroupId,
    actor: args.actorId,
  });
};

const insertSession = async (args: CreateSessionArgs) => {
  const toolContext = await acceptStoredToolContext({
    toolContext: args.toolContext,
    secretRefs: 'verbatim',
  });

  const agent = await db.Agent.findByPk(args.agentId);
  if (!agent) {
    throw new DomainError(
      'AGENT_NOT_FOUND',
      `Agent with id '${args.agentId}' not found.`
    );
  }

  let existingActorId: number | null = null;
  if (args.actorId) {
    existingActorId = await resolveActorId({
      actorId: args.actorId,
      projectId: args.projectId,
    });
  }
  await assertSessionGroup(args);

  const session = await db.sequelize.transaction(async (t) => {
    if (agent.singleSessionPerActor && existingActorId) {
      await checkSingleSessionConflict({
        agentId: agent.id,
        actorId: existingActorId,
        claim: args.idempotency,
        transaction: t,
      });
    }
    const created = await createSessionTransaction({
      projectId: args.projectId,
      agentId: agent.id,
      name: args.name,
      tags: args.tags,
      existingActorId,
      actorGroupId: args.actorGroupId ?? null,
      autoGenerate: args.autoGenerate,
      toolContext,
      inactivityTtlSeconds: args.inactivityTtlSeconds,
      messageDelaySeconds: args.messageDelaySeconds,
      maxContextMessages: args.maxContextMessages,
      systemTags: args.systemTags,
      idempotency: args.idempotency,
      transaction: t,
    });
    await args.onCreated?.({
      sessionDbId: created.id as number,
      transaction: t,
    });
    await emitSessionEvent({
      type: 'sessions.created',
      session: created,
      transaction: t,
    });
    return created;
  });

  return mapSession(await sessions.reload(session));
};

export const createSession = async (args: CreateSessionArgs) => {
  const actorGroupId = openingGroup(args);
  return claimSessionKey({
    projectId: args.projectId,
    claim: args.idempotency,
    toReplay: async (session) => {
      await expireIfInactive(session);
      return mapSession(session);
    },
    create: () => {
      return insertSession({ ...args, actorGroupId });
    },
  });
};
