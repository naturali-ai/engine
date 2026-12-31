import type { AuthUser } from '../Context';
import { db } from '../db';
import { findActor } from './actorResolution';
import type { QueuedNotice } from './agentNotice';
import type { Citation } from './citationVerification';
import {
  readMessageDocument,
  readStoredFileContent,
} from './conversationMessageDocument';
import { claimMessageKey } from './conversationMessageIdempotency';
import { insertMessage } from './conversationMessageWrites';
import { conversationEmbedsTurns } from './conversationRetrieval';
import {
  conversationMessageTags,
  ownerActorPublicId,
} from './conversationSystemTags';
import type { Transaction } from './dbTransaction';
import { storeNamingTurnDocument } from './documentDeletion';
import { createDocument } from './documents';
import { assertEnumField } from './enumField';
import { emitResourceEvent } from './eventBus';
import { NO_PROVENANCE, type ProvenanceCounts } from './generationProvenance';
import { assertMessageFilesReadable } from './messageFileParts';
import type { RequestPrincipal } from './principals';
import { makeResourceAccessor } from './resourceAccessor';
import { agentReferences } from './resourceReferences';
import type { PublicMessages, VendorOptions } from './vendorOptions';
import { outcomeMessages } from './waitingCalls';
import type { WorkAuthority } from './workAuthority';

export const MESSAGE_ROLES = ['user', 'assistant'] as const;

/** The role of a notice the engine writes itself; no write route accepts it. */
export const NOTICE_ROLE = 'system';

export type ConversationMessageRow = InstanceType<
  (typeof db)['ConversationMessage']
> & {
  document?: InstanceType<(typeof db)['Document']> & {
    file?: InstanceType<(typeof db)['File']>;
  };
  actor?: InstanceType<(typeof db)['Actor']> | null;
  agent?: InstanceType<(typeof db)['Agent']> | null;
};

type MessageIncludes = Extract<
  NonNullable<Parameters<typeof db.ConversationMessage.findAll>[0]>['include'],
  unknown[]
>;

/** What {@link mapMessage} reads off a message row. */
export const conversationMessageIncludes = (): MessageIncludes => {
  return [
    {
      model: db.Document,
      as: 'document',
      include: [{ model: db.File, as: 'file' }],
    },
    { model: db.Actor, as: 'actor' },
    { model: db.Agent, as: 'agent' },
  ];
};

const conversationMessages = makeResourceAccessor<ConversationMessageRow>({
  model: () => {
    return db.ConversationMessage;
  },
  includes: conversationMessageIncludes,
  label: 'Conversation message',
});

const mapMessageWith = (args: {
  message: ConversationMessageRow;
  content: string | null;
}) => {
  const { message } = args;
  return {
    role: message.role,
    document_id: message.document?.publicId,
    actor_id: message.actor?.publicId ?? null,
    agent_id: message.agent?.publicId ?? null,
    position: message.position,
    content: args.content,
    file_ids: message.fileIds ?? [],
    metadata: message.metadata ?? undefined,
    citations: message.citations ?? null,
    idempotency_key: message.idempotencyKey,
  };
};

export const mapMessage = async (message: ConversationMessageRow) => {
  return mapMessageWith({
    message,
    content: await readStoredFileContent(message.document?.file),
  });
};

/**
 * The text of one generated assistant message, addressed by the document id the
 * `conversation_messages.generated` event names.
 *
 * Here rather than in the subscriber because the bytes are behind a file the
 * storage backend owns, and `readStoredFileContent` is that reader — a second
 * copy beside the event dispatcher would be a second thing to keep true.
 */
export const readGeneratedMessageContent = async (args: {
  documentPublicId: string;
}): Promise<string | null> => {
  const message = (await db.ConversationMessage.findOne({
    include: [
      {
        model: db.Document,
        as: 'document',
        required: true,
        where: { publicId: args.documentPublicId },
        include: [{ model: db.File, as: 'file' }],
      },
    ],
  })) as ConversationMessageRow | null;

  return readStoredFileContent(message?.document?.file);
};

/**
 * A message's participants come from the conversation's own project, the same
 * scope its `document_id` is already held to. Unscoped, a message could name an
 * actor or agent from another project — and the listing that filters
 * conversations by `actor_id` would then answer across the boundary.
 */
const resolveParticipantDbIds = async (args: {
  actorId?: string | null;
  agentId?: string | null;
  projectId: number;
}): Promise<{ actorDbId: number | null; agentDbId: number | null } | null> => {
  const [actor, agent] = await Promise.all([
    args.actorId
      ? findActor({
          where: { publicId: args.actorId, projectId: args.projectId },
        })
      : null,
    args.agentId
      ? agentReferences.find({
          id: args.agentId,
          projectId: args.projectId,
          reach: 'shares',
        })
      : null,
  ]);
  if (args.actorId && !actor) return null;
  if (args.agentId && !agent) return null;
  return {
    actorDbId: actor ? actor.id : null,
    agentDbId: agent ? agent.id : null,
  };
};

const replayOf = async (message: ConversationMessageRow) => {
  return { ...(await mapMessage(message)), idempotent: true as const };
};

/** The turn an assistant message answers, which announces it as generated. */
type AnsweredTurn = { generationId: string; traceId: string };

/**
 * What {@link insertMessage} runs in its transaction: the message's events, and
 * its record. `content` is read before it, so no storage call holds the
 * conversation's lock.
 */
const announceMessage = (args: {
  conversationId: string;
  projectId: number;
  content: string | null;
  answers?: AnsweredTurn;
}) => {
  return async (written: {
    message: InstanceType<(typeof db)['ConversationMessage']>;
    transaction: Transaction;
  }) => {
    const { transaction } = written;
    const message = await conversationMessages.reload(written.message, {
      transaction,
    });
    const mapped = mapMessageWith({ message, content: args.content });
    const event = {
      transaction,
      projectId: args.projectId,
      resourceType: 'conversation_message',
      resourceId: mapped.document_id!,
      path: message.document?.file?.path,
    } as const;
    const data = { ...mapped, conversation_id: args.conversationId };
    await emitResourceEvent({
      ...event,
      type: 'conversation_messages.created',
      data,
    });
    if (args.answers) {
      await emitResourceEvent({
        ...event,
        type: 'conversation_messages.generated',
        data: {
          ...data,
          generation_id: args.answers.generationId,
          trace_id: args.answers.traceId,
        },
      });
    }
    return mapped;
  };
};

type AddConversationMessageArgs = {
  conversationId: string;
  message: string;
  role: string;
  actorId?: string | null;
  agentId?: string | null;
  position?: number;
  metadata?: Record<string, unknown>;
  /**
   * Files the turn sends the model natively, and who names them: each must be
   * in the conversation's project and downloadable by that writer.
   */
  files?: {
    ids: string[];
    authority: WorkAuthority | null;
    authUser?: AuthUser;
  };
  responseMessages?: PublicMessages;
  vendorOptions?: VendorOptions;
  /** The verified citations of the turn an assistant message answers. */
  citations?: Citation[];
  idempotencyKey?: string | null;
  idempotencyDigest?: string | null;
  /** Set by the turn that generated the message. */
  answers?: AnsweredTurn;
  provenance: ProvenanceCounts;
  /** Who the turn's embedding acts as, when the conversation embeds turns. */
  embedAs: RequestPrincipal | null;
  /** Writes that commit with the message. */
  within?: (transaction: Transaction) => Promise<void>;
};

type ConversationRow = InstanceType<(typeof db)['Conversation']>;

const createTextMessage = async (
  args: AddConversationMessageArgs & { conversation: ConversationRow }
) => {
  const { conversation } = args;
  const participants = await resolveParticipantDbIds({
    actorId: args.actorId,
    agentId: args.agentId,
    projectId: conversation.projectId,
  });
  if (!participants) return null;
  const { actorDbId, agentDbId } = participants;
  if (args.files) {
    await assertMessageFilesReadable({
      fileIds: args.files.ids,
      role: args.role,
      turnProjectId: conversation.projectId,
      authority: args.files.authority,
      authUser: args.files.authUser,
    });
  }

  const createdDoc = await createDocument({
    projectId: conversation.projectId,
    content: args.message,
    system: { module: 'conversations', dir: args.conversationId },
    // The turn's author is an actor or agent, recorded in its system tags.
    createdBy: null,
    embedAs: args.embedAs,
    systemTags: conversationMessageTags({
      conversationPublicId: args.conversationId,
      ownerActorPublicId: ownerActorPublicId(conversation),
      agentPublicId: args.agentId,
      role: args.role,
    }),
    embed: await conversationEmbedsTurns({
      conversationId: conversation.id as number,
      projectId: conversation.projectId,
    }),
  });

  return storeNamingTurnDocument({
    id: createdDoc.id,
    write: async () => {
      const named = await readMessageDocument({
        documentId: createdDoc.id,
        projectId: conversation.projectId,
      });

      return insertMessage({
        announce: announceMessage({
          conversationId: args.conversationId,
          projectId: conversation.projectId,
          content: named.content,
          answers: args.answers,
        }),
        conversationId: conversation.id,
        document: named.document,
        role: args.role,
        actorId: actorDbId,
        agentId: agentDbId,
        position: args.position,
        metadata: args.metadata,
        fileIds: args.files?.ids,
        responseMessages: args.responseMessages,
        vendorOptions: args.vendorOptions,
        citations: args.citations,
        idempotencyKey: args.idempotencyKey ?? null,
        idempotencyDigest: args.idempotencyDigest,
        generationPublicId: args.answers?.generationId,
        provenance: args.provenance,
        within: args.within,
      });
    },
  });
};

const writeTextMessage = async (args: AddConversationMessageArgs) => {
  const conversation = await db.Conversation.findOne({
    where: { publicId: args.conversationId },
    // The owner rides along: every turn is stamped with it, so a per-actor
    // knowledge filter and an IAM condition both have something to name.
    include: [{ model: db.Actor, as: 'actor' }],
  });
  if (!conversation) return null;
  return claimMessageKey({
    conversationId: conversation.id,
    idempotencyKey: args.idempotencyKey,
    idempotencyDigest: args.idempotencyDigest,
    toReplay: replayOf,
    create: () => {
      return createTextMessage({ ...args, conversation });
    },
  });
};

export const addConversationMessage = async (
  args: AddConversationMessageArgs
) => {
  assertEnumField({ field: 'role', value: args.role, allowed: MESSAGE_ROLES });
  return writeTextMessage(args);
};

/**
 * Writes a notice of the engine's own, such as a settled decision, into a
 * conversation. No participant wrote it, so it carries no actor. The model reads
 * the outcome it gives back to a call as that call's result.
 */
export const addConversationNotice = async (args: {
  conversationId: string;
  notice: QueuedNotice;
  idempotencyKey?: string;
  idempotencyDigest?: string;
}) => {
  const { notice, ...message } = args;
  return writeTextMessage({
    ...message,
    message: notice.text,
    responseMessages: await outcomeMessages(notice),
    role: NOTICE_ROLE,
    actorId: null,
    provenance: NO_PROVENANCE,
    embedAs: null,
  });
};

type AddConversationDocumentMessageArgs = {
  conversationId: string;
  documentId: string;
  role: string;
  actorId?: string | null;
  agentId?: string | null;
  position?: number;
  metadata?: Record<string, unknown>;
  idempotencyKey?: string | null;
  idempotencyDigest?: string | null;
  provenance: ProvenanceCounts;
};

const createDocumentMessage = async (
  args: AddConversationDocumentMessageArgs & { conversation: ConversationRow }
) => {
  const { conversation } = args;
  const participants = await resolveParticipantDbIds({
    actorId: args.actorId,
    agentId: args.agentId,
    projectId: conversation.projectId,
  });

  if (!participants) {
    return null;
  }

  const named = await readMessageDocument({
    documentId: args.documentId,
    projectId: conversation.projectId,
  });

  return insertMessage({
    announce: announceMessage({
      conversationId: args.conversationId,
      projectId: conversation.projectId,
      content: named.content,
    }),
    conversationId: conversation.id,
    document: named.document,
    role: args.role,
    actorId: participants.actorDbId,
    agentId: participants.agentDbId,
    position: args.position,
    metadata: args.metadata,
    idempotencyKey: args.idempotencyKey ?? null,
    idempotencyDigest: args.idempotencyDigest,
    provenance: args.provenance,
  });
};

export const addConversationDocumentMessage = async (
  args: AddConversationDocumentMessageArgs
) => {
  assertEnumField({ field: 'role', value: args.role, allowed: MESSAGE_ROLES });

  const conversation = await db.Conversation.findOne({
    where: { publicId: args.conversationId },
  });

  if (!conversation) {
    return null;
  }

  return claimMessageKey({
    conversationId: conversation.id,
    idempotencyKey: args.idempotencyKey,
    idempotencyDigest: args.idempotencyDigest,
    toReplay: replayOf,
    create: () => {
      return createDocumentMessage({ ...args, conversation });
    },
  });
};

/** One message of a conversation, with what {@link mapMessage} reads off it. */
export const findMessageRow = async (args: {
  conversationPublicId: string;
  documentPublicId: string;
}): Promise<ConversationMessageRow | null> => {
  return db.ConversationMessage.findOne({
    include: [
      {
        model: db.Conversation,
        as: 'conversation',
        where: { publicId: args.conversationPublicId },
        required: true,
      },
      {
        model: db.Document,
        as: 'document',
        where: { publicId: args.documentPublicId },
        required: true,
        include: [{ model: db.File, as: 'file' }],
      },
      { model: db.Actor, as: 'actor' },
      { model: db.Agent, as: 'agent' },
    ],
  });
};
