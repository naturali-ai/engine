/**
 * Session forking — branching a new session from a point in another session's
 * history. Two decisions shape everything here.
 *
 * **Fork by reference, not by copy.** The fork's conversation gets its own
 * `ConversationMessage` rows pointing at the *same* `Document` rows, which the
 * conversation-scoped uniqueness constraints already permit. One stored copy
 * means a retention purge erases parent and fork together, and a fork cannot
 * drift from what actually happened.
 *
 * **Replay, never re-invoke.** Nothing here runs a tool or a generation; the
 * recorded chain rides along on each message's `responseMessages`, which
 * `conversationGeneration` expands into model input, so `send_email` is not
 * sent twice by exploring a "what if".
 */
import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import { ownerActorWhere } from './actorOwnership';
import { contentColumns, writeMessageRows } from './conversationMessageWrites';
import { type Transaction } from './dbTransaction';
import { provenanceColumns, storedProvenance } from './generationProvenance';
import { paginatedList } from './pagination';
import { agentReferences } from './resourceReferences';
import { sessionIncludes, type SessionRow, sessions } from './sessionAccessor';
import { mapSession } from './sessionMapper';
import { openSession, type SessionOpener } from './sessionTransaction';
import { acceptStoredToolContextUpdate } from './toolContextCarrier';

const log = createDebug('naturali-engine:session-fork');

type ParentSession = InstanceType<(typeof db)['Session']> & {
  actor?: InstanceType<(typeof db)['Actor']> | null;
};

const loadParentSession = async (args: {
  agentId: number;
  sessionId: string;
}): Promise<ParentSession> => {
  const session = await db.Session.findOne({
    where: { publicId: args.sessionId, agentId: args.agentId },
    include: [{ model: db.Actor, as: 'actor', attributes: ['publicId'] }],
  });

  if (!session) {
    throw notFound({ noun: 'Session', id: args.sessionId });
  }

  return session;
};

/**
 * The agent the fork runs against: the override when one is given, the parent's
 * otherwise.
 *
 * An override from another project is refused. A fork carries the parent's
 * documents into the new session, so allowing one would move project-owned
 * content across a project boundary — the one thing the project scope exists to
 * prevent.
 *
 * That single comparison is also the whole credential-scope check: the caller
 * already had to reach the parent session, so an agent in the parent's project
 * is by construction one they can reach too. There is no second scope test to
 * keep in sync here.
 */
const resolveForkAgent = async (args: {
  parent: ParentSession;
  parentAgentId: number;
  agentPublicId?: string | null;
}): Promise<InstanceType<(typeof db)['Agent']>> => {
  if (!args.agentPublicId) {
    return db.Agent.findByPk(args.parentAgentId, { rejectOnEmpty: true });
  }

  const agent = await agentReferences.find({
    id: args.agentPublicId,
    projectId: args.parent.projectId as number,
    reach: 'project',
  });
  if (!agent) {
    throw new DomainError(
      'AGENT_NOT_FOUND',
      `Agent '${args.agentPublicId}' not found in this project.`
    );
  }

  return agent;
};

/**
 * The parent messages the fork inherits: everything up to and including
 * `forkAtPosition`, or the whole history when it is omitted.
 *
 * A position that names no message is a `400` rather than a silently shorter
 * fork — a caller branching at a message that is not there has the wrong
 * history in mind, and a fork with the wrong context produces garbage no error
 * would explain.
 */
const loadForkedMessages = async (args: {
  conversationId: number;
  forkAtPosition?: number | null;
}) => {
  const messages = await db.ConversationMessage.findAll({
    where: { conversationId: args.conversationId },
    order: [['position', 'ASC']],
  });

  if (args.forkAtPosition === undefined || args.forkAtPosition === null) {
    return messages;
  }

  const position = args.forkAtPosition;
  if (!Number.isInteger(position) || position < 0) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'fork_at_position must be a non-negative integer.'
    );
  }

  const branchPoint = messages.find((message) => {
    return message.position === position;
  });
  if (!branchPoint) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `fork_at_position ${position} does not exist in the parent conversation.`
    );
  }

  return messages.filter((message) => {
    return message.position <= position;
  });
};

/**
 * Copies the parent's message ordering into the fork's conversation.
 *
 * `documentId` is carried over verbatim — that reference *is* the feature.
 * `idempotencyKey` is not: the key belongs to the request that wrote the
 * original message, and copying it would make a later, unrelated write in the
 * fork dedupe against a message the caller never sent there. A message whose
 * document was deleted since it was read is omitted, as its delete took it
 * from the parent too.
 */
const copyMessagesIntoFork = async (args: {
  messages: InstanceType<(typeof db)['ConversationMessage']>[];
  conversationId: number;
  transaction: Transaction;
}) => {
  return writeMessageRows({
    rows: args.messages.map((message) => {
      return {
        conversationId: args.conversationId,
        documentId: message.documentId,
        role: message.role,
        actorId: message.actorId ?? null,
        agentId: message.agentId ?? null,
        position: message.position,
        ...contentColumns(message),
        ...provenanceColumns(storedProvenance(message)),
        idempotencyKey: null,
      };
    }),
    transaction: args.transaction,
    documentGone: 'omit',
  });
};

/** The fork's read shape. */
const presentFork = async (args: {
  fork: Parameters<typeof sessions.reload>[0];
  messageCount: number;
}) => {
  const fork = await sessions.reload(args.fork);
  const mapped = mapSession(fork);

  log(
    'forkSession: created session=%s messages=%d',
    mapped.id,
    args.messageCount
  );

  return mapped;
};

/** The per-session settings a fork carries over from its parent. */
const inheritedSettings = (parent: {
  inactivityTtlSeconds: number | null;
  messageDelaySeconds: number | null;
  maxContextMessages: number | null;
}) => {
  return {
    inactivityTtlSeconds: parent.inactivityTtlSeconds ?? 0,
    messageDelaySeconds: parent.messageDelaySeconds ?? null,
    maxContextMessages: parent.maxContextMessages ?? null,
  };
};

/**
 * Whose the fork is. One a request serving an actor makes is that actor's, as
 * any session it opens. One of a session in a group stays with the member, as
 * a group caps only a member's turns. Any other is nobody's, so an agent held
 * to one open session per actor can still be forked.
 */
const forkOpener = (args: {
  parent: ParentSession;
  serves: string | null;
  credentialGroup: string | null;
}): SessionOpener => {
  const { parent, serves, credentialGroup } = args;
  const actorGroupId = parent.actorGroupPublicId ?? null;
  const member = actorGroupId ? (parent.actor?.publicId ?? null) : null;
  return { actorId: serves ?? member, actorGroupId, credentialGroup };
};

export const forkSession = async (args: {
  agentId: number;
  sessionId: string;
  /** The actor the request serves; null when it serves none. */
  serves: string | null;
  /** The group the request acts in; null for none. */
  credentialGroup: string | null;
  forkAtPosition?: number | null;
  agentPublicId?: string | null;
  name?: string | null;
  tags?: Record<string, string> | null;
  toolContext?: Record<string, string> | null;
}) => {
  log(
    'forkSession: sessionId=%s forkAtPosition=%s agentPublicId=%s',
    args.sessionId,
    args.forkAtPosition,
    args.agentPublicId
  );

  // `undefined` is the only value that inherits: an explicit bag overrides the
  // parent's, and an explicit empty one overrides it with nothing.
  const toolContext = await acceptStoredToolContextUpdate({
    toolContext: args.toolContext,
    secretRefs: 'verbatim',
  });

  const parent = await loadParentSession({
    agentId: args.agentId,
    sessionId: args.sessionId,
  });

  const agent = await resolveForkAgent({
    parent,
    parentAgentId: args.agentId,
    agentPublicId: args.agentPublicId,
  });

  const messages = await loadForkedMessages({
    conversationId: parent.conversationId,
    forkAtPosition: args.forkAtPosition,
  });

  // All-or-nothing: a session whose conversation is missing half the branched
  // history is worse than no fork at all, because nothing about it looks wrong.
  let messageCount = 0;
  const fork = await openSession({
    agent,
    opener: forkOpener({ ...args, parent }),
    conversationName: args.name ?? parent.name ?? null,
    session: {
      projectId: parent.projectId,
      name: args.name ?? null,
      tags: args.tags ?? null,
      // Inert by construction: creating a branch and running it are separate
      // acts, so `POST /fork` never triggers a generation.
      autoGenerate: false,
      toolContext:
        toolContext === undefined ? (parent.toolContext ?? null) : toolContext,
      ...inheritedSettings(parent),
      forkedFromSessionId: parent.id,
      forkedFromPosition:
        args.forkAtPosition === undefined ? null : args.forkAtPosition,
    },
    onCreated: async ({ session, transaction }) => {
      const copied = await copyMessagesIntoFork({
        messages,
        conversationId: session.conversationId,
        transaction,
      });
      messageCount = copied.length;
    },
  });

  return presentFork({ fork, messageCount });
};

/** The sessions forked directly from this one. One level, never a tree. */
export const listSessionForks = async (args: {
  agentId: number;
  sessionId: string;
  /** The one actor whose forks are listed; `undefined` is every actor. */
  actorId: string | undefined;
  limit?: number;
  cursor?: string;
}) => {
  const parent = await loadParentSession({
    agentId: args.agentId,
    sessionId: args.sessionId,
  });

  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: {
      agentId: args.agentId,
      sessionId: args.sessionId,
      ...(args.actorId ? { actorId: args.actorId } : {}),
    },
    where: {
      forkedFromSessionId: parent.id,
      ...(await ownerActorWhere({ actorId: args.actorId })),
    },
    order: [['createdAt', 'DESC']],
    model: db.Session,
    query: ({ where, limit, order }) => {
      return db.Session.findAll({
        where,
        include: sessionIncludes(),
        order,
        limit,
      });
    },
    map: (session: SessionRow) => {
      return mapSession(session);
    },
  });
};
