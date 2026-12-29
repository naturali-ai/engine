import { db } from '../db';
import { DomainError } from '../errors';
import type { Transaction } from './dbTransaction';
import { sessions } from './sessionAccessor';
import {
  claimSessionKey,
  type SessionCreateIdempotency,
} from './sessionCreateIdempotency';
import { mapSession } from './sessionMapper';
import { expireIfInactive } from './sessions';
import { openSession, type SessionFields } from './sessionTransaction';
import type { SystemTags } from './tags';
import { acceptStoredToolContext } from './toolContextCarrier';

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

/** Every field a create leaves out, at the value it stores. */
const sessionFieldsOf = (
  args: Omit<CreateSessionArgs, 'toolContext'> & {
    toolContext: Record<string, string> | null;
  }
): SessionFields => {
  return {
    projectId: args.projectId,
    name: args.name ?? null,
    tags: args.tags,
    autoGenerate: args.autoGenerate ?? false,
    toolContext: args.toolContext,
    inactivityTtlSeconds: args.inactivityTtlSeconds ?? 0,
    messageDelaySeconds: args.messageDelaySeconds ?? null,
    maxContextMessages: args.maxContextMessages ?? null,
    ...(args.systemTags && { systemTags: args.systemTags }),
  };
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

  const { onCreated } = args;
  const session = await openSession({
    agent,
    opener: {
      actorId: args.actorId ?? null,
      actorGroupId: args.actorGroupId ?? null,
      credentialGroup: args.credentialGroup,
    },
    conversationName: args.name ?? null,
    session: sessionFieldsOf({ ...args, toolContext: toolContext ?? null }),
    idempotency: args.idempotency,
    ...(onCreated && {
      onCreated: ({ session: created, transaction }) => {
        return onCreated({ sessionDbId: created.id as number, transaction });
      },
    }),
  });

  return mapSession(await sessions.reload(session));
};

export const createSession = async (args: CreateSessionArgs) => {
  return claimSessionKey({
    projectId: args.projectId,
    claim: args.idempotency,
    toReplay: async (session) => {
      await expireIfInactive(session);
      return mapSession(session);
    },
    create: () => {
      return insertSession(args);
    },
  });
};
