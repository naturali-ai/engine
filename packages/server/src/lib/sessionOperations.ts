import type { AuthUser } from '../Context';
import { db } from '../db';
import { DomainError, notFound } from '../errors';
import { withActorGroup } from './actorGroupContext';
import {
  type CreateGenerationArgs,
  submitToolOutputs,
} from './agentGeneration';
import type { GenerationIds } from './agentGenerationTypes';
import {
  assertGenerationAnswersConversation,
  generateConversationMessage,
  storeResumedConversationTurn,
} from './conversationGeneration';
import { startConversationMessage } from './conversationTurnStart';
import { mapGeneratedTurn } from './generatedTurn';
import { requireCallerActor } from './generationAttribution';
import type { GenerationIdempotency } from './generationIdempotency';
import { sessionIncludes } from './sessionAccessor';
import { triggerOrScheduleGeneration } from './sessionDelayHelpers';
import {
  addResolvedSessionUserMessage,
  assertSessionMessageInput,
} from './sessionMessageHelpers';
import { takeSessionTurn } from './sessionTurnMark';
import { stableDigest } from './stableDigest';
import type { WorkAuthority } from './workAuthority';

/**
 * Internal helper that returns the raw Session model instance.
 */
export const findSessionRecord = async (args: {
  agentId: number;
  sessionId: string;
}): Promise<InstanceType<(typeof db)['Session']> | null> => {
  return db.Session.findOne({
    where: { publicId: args.sessionId, agentId: args.agentId },
    include: sessionIncludes(),
  });
};

/**
 * The session's answer for a settled turn. The turn's `generations.*` event is
 * emitted by the generation itself, whichever transport ran it.
 */
const buildGenerationResult = (
  result: Awaited<ReturnType<typeof generateConversationMessage>>
) => {
  return mapGeneratedTurn(result);
};

const checkSessionExpiry = async (
  session: InstanceType<(typeof db)['Session']>
) => {
  const ttl = session.inactivityTtlSeconds;
  if (!ttl) {
    return;
  }
  const lastActivity = session.lastActivityAt ?? session.createdAt;
  const elapsed = Date.now() - new Date(lastActivity).getTime();
  if (elapsed > ttl * 1000) {
    if (session.status !== 'expired') {
      // An expired session can never dispatch another tool call, so keeping
      // the bag would only park a credential at rest.
      await session.update({ status: 'expired', toolContext: null });
    }
    throw new DomainError(
      'SESSION_EXPIRED',
      'The session has expired due to inactivity.'
    );
  }
};

/**
 * The agent a session runs. A grantee's session on a shared agent outlives the
 * agent when its owner deletes it; such a session can be read but not run.
 */
const requireSessionAgent = (
  session: InstanceType<(typeof db)['Session']>
): InstanceType<(typeof db)['Agent']> => {
  if (!session.agent) {
    throw new DomainError(
      'AGENT_NOT_FOUND',
      `Session '${session.publicId}' names agent '${session.agentPublicId}', which no longer exists.`
    );
  }
  return session.agent;
};

export type SessionTurnArgs = {
  agentId: number;
  sessionId: string;
  // The author of the message the turn answers, when not the session's actor.
  actorId?: string;
  model?: string;
  toolContext?: Record<string, string>;
  // See `CreateGenerationArgs.connectionNotice`.
  connectionNotice?: boolean;
  // The authority the turn's calls run under: the driving request's, or the
  // one a request-less continuation stores. Required so every caller states it.
  authority: WorkAuthority | null;
  // The caller, when a request drove the turn; `undefined` for a continuation.
  authUser: AuthUser | undefined;
  // The generation this turn continues, when a resumption drove it (an
  // approval's continuation). Declares the chain so it is bounded and linked;
  // a person's own message leaves it unset.
  initiatorGenerationId?: string | null;
  // See `CreateGenerationArgs.channelTurn`.
  channelTurn?: boolean;
  // The key this turn claims, from `claimSessionTurn` alone.
  idempotency?: GenerationIdempotency;
  // Called once the turn's generation record exists, before the provider is.
  onRecorded?: CreateGenerationArgs['onRecorded'];
  // Called with each delta of the answer's text, for a caller streaming it.
  onTextDelta?: CreateGenerationArgs['onTextDelta'];
};

/**
 * Checks that the session takes a turn and marks it busy. `forget` drops this
 * process's hold on the turn; `end` also frees the session, given what the
 * turn threw, if it did.
 */
const openSessionTurn = async (args: SessionTurnArgs) => {
  const session = await findSessionRecord({
    agentId: args.agentId,
    sessionId: args.sessionId,
  });

  if (!session) {
    throw notFound({ noun: 'Session', id: args.sessionId });
  }

  if (session.status === 'closed') {
    throw new DomainError(
      'SESSION_CLOSED',
      'The session is closed. Open a new session to continue.'
    );
  }

  await checkSessionExpiry(session);

  const conversation = session.conversation as InstanceType<
    (typeof db)['Conversation']
  >;
  const agent = requireSessionAgent(session);
  // Both layers are caller-owned and a request value wins. The server-derived
  // identity keys are deliberately not pinned here — they are stamped at the
  // generation chokepoint, which covers every entry point uniformly;
  // the per-path pin that lived here left the sibling paths open.
  const mergedToolContext = {
    ...(session.toolContext ?? {}),
    ...(args.toolContext ?? {}),
  };

  const hold = await takeSessionTurn({
    session,
    agentId: args.agentId,
    idempotencyKey: args.idempotency?.key,
  });
  return {
    forget: hold.forget,
    end: hold.end,
    turn: {
      conversationId: conversation.publicId,
      agentId: agent.publicId,
      model: args.model,
      toolContext: mergedToolContext,
      connectionNotice: args.connectionNotice,
      abortSignal: hold.signal,
      // The actor is a typed argument or the session record's, never read
      // off `mergedToolContext` — that bag is caller-overridable, so trusting
      // it would let a caller bill another actor.
      sessionId: session.publicId,
      actorId: args.actorId,
      authority: args.authority,
      authUser: args.authUser,
      initiatorGenerationId: args.initiatorGenerationId,
      maxContextMessages: session.maxContextMessages,
      channelTurn: args.channelTurn,
      idempotency: args.idempotency,
      onRecorded: args.onRecorded,
      onTextDelta: args.onTextDelta,
    },
  };
};

export const generateSessionResponse = async (args: SessionTurnArgs) => {
  const { end, turn } = await openSessionTurn(args);
  let result: Awaited<ReturnType<typeof generateConversationMessage>>;
  try {
    result = await generateConversationMessage(turn);
  } catch (error) {
    await end(error);
    throw error;
  }
  await end();
  return buildGenerationResult(result);
};

/**
 * Starts the session's turn on the queue. The session stays busy until the
 * turn settles, which frees it.
 */
export const startSessionResponse = async (
  args: Omit<SessionTurnArgs, 'initiatorGenerationId'>
): Promise<GenerationIds> => {
  const { end, forget, turn } = await openSessionTurn(args);
  try {
    return await startConversationMessage({ ...turn, onLeft: forget });
  } catch (error) {
    await end(error);
    throw error;
  }
};

export const findSessionAcceptingMessages = async (args: {
  agentId: number;
  sessionId: string;
}): Promise<NonNullable<Awaited<ReturnType<typeof findSessionRecord>>>> => {
  const session = await findSessionRecord(args);

  if (!session) {
    throw notFound({ noun: 'Session', id: args.sessionId });
  }

  if (session.status === 'closed') {
    throw new DomainError(
      'SESSION_CLOSED',
      'The session is closed. Open a new session to continue.'
    );
  }

  if (session.status === 'expired') {
    throw new DomainError(
      'SESSION_EXPIRED',
      'The session has expired due to inactivity. Open a new session to continue.'
    );
  }

  return session;
};

/** The public id of the actor a session message names as its author, if any. */
const messageAuthor = async (args: {
  actorId: unknown;
  projectId: number;
  authority: WorkAuthority | null;
  caller: AuthUser | undefined;
}): Promise<string | undefined> => {
  if (args.actorId === undefined) return undefined;
  return (await requireCallerActor(args)).publicId;
};

type SessionMessageArgs = {
  agentId: number;
  sessionId: string;
  // The message's author, an actor of the session's project the caller may
  // read; absent, the session's actor.
  actorId?: unknown;
  message?: string;
  documentId?: string;
  fileIds?: string[];
  toolContext?: Record<string, string>;
  authUser: AuthUser | undefined;
  idempotencyKey?: string;
  authority: WorkAuthority | null;
};

/** Saves a user message in the session's conversation; starts no turn. */
const appendSessionMessage = async (args: SessionMessageArgs) => {
  const session = await findSessionAcceptingMessages({
    agentId: args.agentId,
    sessionId: args.sessionId,
  });

  const conversation = session.conversation as InstanceType<
    (typeof db)['Conversation']
  >;
  assertSessionMessageInput({
    message: args.message,
    documentId: args.documentId,
    fileIds: args.fileIds,
  });

  const author = await messageAuthor({
    actorId: args.actorId,
    projectId: session.projectId,
    authority: args.authority,
    caller: args.authUser,
  });

  const actorId = author ?? session.actor?.publicId ?? null;
  const { resolvedContent, userMsg } = await addResolvedSessionUserMessage({
    conversationId: conversation.publicId,
    projectId: conversation.projectId,
    actorId,
    authority: await withActorGroup({
      authority: args.authority,
      sessionGroup: session.actorGroupPublicId ?? null,
      actor: actorId,
    }),
    message: args.message,
    documentId: args.documentId,
    fileIds: args.fileIds,
    authUser: args.authUser,
    idempotencyKey: args.idempotencyKey,
    // The request a key names: what the message says and what its tools see.
    idempotencyDigest: args.idempotencyKey
      ? stableDigest({
          message: args.message,
          documentId: args.documentId,
          fileIds: args.fileIds,
          toolContext: args.toolContext,
          actorId: author,
        })
      : undefined,
  });
  const replayed = (userMsg as { idempotent?: boolean }).idempotent === true;
  if (!replayed) await session.update({ lastActivityAt: new Date() });

  return {
    session,
    author,
    replayed,
    savedContent: userMsg.content ?? resolvedContent.content,
    savedDocumentId: userMsg.document_id ?? resolvedContent.documentId,
  };
};

export const addSessionMessage = async (
  args: SessionMessageArgs & {
    // Forwarded to the turn the message starts; see `generateSessionResponse`.
    connectionNotice?: boolean;
  }
) => {
  const { session, author, replayed, savedContent, savedDocumentId } =
    await appendSessionMessage(args);
  if (replayed) {
    return {
      role: 'user' as const,
      content: savedContent,
      document_id: savedDocumentId,
      idempotent: true as const,
    };
  }

  return triggerOrScheduleGeneration({
    session,
    agentId: args.agentId,
    sessionId: args.sessionId,
    actorId: author,
    savedContent,
    savedDocumentId,
    toolContext: args.toolContext,
    connectionNotice: args.connectionNotice,
    authority: args.authority,
    authUser: args.authUser,
    generateFn: generateSessionResponse,
  });
};

const fetchSessionAndConversation = async (args: {
  agentId: number;
  sessionId: string;
}) => {
  const session = await findSessionRecord({
    agentId: args.agentId,
    sessionId: args.sessionId,
  });

  if (!session) {
    throw notFound({ noun: 'Session', id: args.sessionId });
  }

  const conversation = session.conversation as InstanceType<
    (typeof db)['Conversation']
  >;
  const agent = requireSessionAgent(session);

  return { session, conversation, agent };
};

export const submitSessionToolOutputs = async (args: {
  agentId: number;
  agentPublicId: string;
  sessionId: string;
  generationId: string;
  toolOutputs: Array<{ toolCallId: string; output: unknown }>;
  // See `generateSessionResponse`.
  authority: WorkAuthority | null;
  // Who the resumed segment's tool calls are recorded as acting as.
  authUser: AuthUser | undefined;
}) => {
  const { conversation } = await fetchSessionAndConversation({
    agentId: args.agentId,
    sessionId: args.sessionId,
  });

  // Before any output is submitted, so a refused generation stays paused.
  await assertGenerationAnswersConversation({
    generationId: args.generationId,
    conversationId: conversation.id,
  });

  const result = await submitToolOutputs({
    agentId: args.agentPublicId,
    generationId: args.generationId,
    toolOutputs: args.toolOutputs,
    authority: args.authority,
  });

  const turn = await storeResumedConversationTurn({
    result,
    agentId: args.agentPublicId,
  });
  if (!turn) {
    throw notFound({
      noun: 'Conversation',
      id: conversation.publicId as string,
    });
  }
  return mapGeneratedTurn(turn);
};

export { getSessionTags, updateSessionTags } from './sessionTags';
