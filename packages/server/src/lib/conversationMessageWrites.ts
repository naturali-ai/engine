import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import { lockForTransaction } from './advisoryLocks';
import type { Citation } from './citationVerification';
import { type Transaction } from './dbTransaction';
import {
  provenanceColumns,
  type ProvenanceCounts,
} from './generationProvenance';
import { isUniqueViolationOf } from './uniqueViolation';
import type { PublicMessages, VendorOptions } from './vendorOptions';

const log = createDebug('naturali-engine:conversationMessages');

const resolveMessagePosition = async (args: {
  conversationId: number;
  position?: number;
  transaction: Transaction;
}): Promise<number> => {
  if (args.position === undefined) {
    const maxMessage = await db.ConversationMessage.findOne({
      where: { conversationId: args.conversationId },
      order: [['position', 'DESC']],
      transaction: args.transaction,
    });
    return maxMessage ? maxMessage.position + 1 : 0;
  }

  const collision = await db.ConversationMessage.findOne({
    where: { conversationId: args.conversationId, position: args.position },
    transaction: args.transaction,
  });
  if (collision) {
    const toShift = await db.ConversationMessage.findAll({
      where: { conversationId: args.conversationId },
      order: [['position', 'DESC']],
      transaction: args.transaction,
    });
    for (const m of toShift) {
      if (m.position >= args.position) {
        await m.update(
          { position: m.position + 1 },
          { transaction: args.transaction }
        );
      }
    }
  }

  return args.position;
};

const POSITION_INDEX = 'conversation_messages_conversation_id_position_unique';

/**
 * What a message row carries beside who wrote it and where: the one list a
 * fork copies and an insert writes, so a new column reaches both.
 */
type MessageContent = {
  metadata?: Record<string, unknown> | null;
  fileIds?: string[] | null;
  responseMessages?: unknown[] | null;
  vendorOptions?: unknown[] | null;
  citations?: unknown[] | null;
};

type InsertMessageArgs = {
  conversationId: number;
  /** The document the message names, read before the transaction. */
  document: { id: number; publicId: string };
  role: string;
  actorId?: number | null;
  agentId?: number | null;
  position?: number;
  metadata?: Record<string, unknown>;
  fileIds?: string[];
  responseMessages?: PublicMessages;
  vendorOptions?: VendorOptions;
  /** The producing turn's verified citations; `[]` when it cited none. */
  citations?: Citation[];
  idempotencyKey: string | null;
  idempotencyDigest?: string | null;
  /** The generation an assistant message answers; a fork copies none. */
  generationPublicId?: string;
  /** What the message's content feeds a turn it is sent to. */
  provenance: ProvenanceCounts;
  /** Writes that commit with the message. */
  within?: (transaction: Transaction) => Promise<void>;
};

type MessageRow = InstanceType<(typeof db)['ConversationMessage']>;

// Absent and empty optional bags are both stored as null; `citations` keeps
// `[]`, a turn that cited and had none verified.
export const contentColumns = (args: MessageContent) => {
  return {
    metadata: args.metadata ?? null,
    fileIds: args.fileIds?.length ? args.fileIds : null,
    responseMessages: args.responseMessages ?? null,
    vendorOptions: args.vendorOptions?.length ? args.vendorOptions : null,
    citations: args.citations ?? null,
  };
};

const messageColumns = (args: InsertMessageArgs) => {
  return {
    conversationId: args.conversationId,
    documentId: args.document.id,
    role: args.role,
    actorId: args.actorId ?? null,
    agentId: args.agentId ?? null,
    generationPublicId: args.generationPublicId ?? null,
    ...contentColumns(args),
    ...provenanceColumns(args.provenance),
    idempotencyKey: args.idempotencyKey,
    idempotencyDigest: args.idempotencyKey
      ? (args.idempotencyDigest ?? null)
      : null,
  };
};

type MessageRowValues = Parameters<
  (typeof db)['ConversationMessage']['bulkCreate']
>[0][number] & { documentId: number };

/**
 * The one statement that writes message rows. It holds every document the rows
 * name FOR KEY SHARE until they commit, so a delete waits for them;
 * `documentGone` answers a row whose document a delete committed since it was
 * read: `omit` drops the row, a function's error refuses the write.
 */
export const writeMessageRows = async (args: {
  rows: MessageRowValues[];
  transaction: Transaction;
  documentGone: 'omit' | ((documentId: number) => Error);
}): Promise<MessageRow[]> => {
  if (args.rows.length === 0) return [];
  const documentIds = [
    ...new Set(
      args.rows.map((row) => {
        return row.documentId;
      })
    ),
  ];
  const held = await db.Document.findAll({
    attributes: ['id'],
    where: { id: documentIds },
    // One lock order across writers, so two never deadlock on each other.
    order: [['id', 'ASC']],
    lock: args.transaction.LOCK.KEY_SHARE,
    transaction: args.transaction,
  });
  const heldIds = new Set(
    held.map((document) => {
      return document.id as number;
    })
  );
  const gone = documentIds.filter((id) => {
    return !heldIds.has(id);
  });
  if (gone.length > 0) {
    log('writeMessageRows: documents gone=%o', gone);
    if (args.documentGone !== 'omit') throw args.documentGone(gone[0]);
  }

  const rows = args.rows.filter((row) => {
    return heldIds.has(row.documentId);
  });
  return db.ConversationMessage.bulkCreate(rows, {
    transaction: args.transaction,
  });
};

/**
 * The one writer of a conversation's message rows. Writes to one conversation
 * hold its lock while they resolve and take a `position`, so concurrent writes
 * queue rather than collide on the unique index.
 */
export const insertMessage = async <T>(
  args: InsertMessageArgs & {
    /** Stores the message's events in its transaction, and answers it mapped. */
    announce: (written: {
      message: MessageRow;
      transaction: Transaction;
    }) => Promise<T>;
  }
): Promise<T> => {
  log(
    'insertMessage: conversationId=%d position=%s',
    args.conversationId,
    args.position
  );
  try {
    return await db.sequelize.transaction(async (t) => {
      await lockForTransaction({
        sequelize: db.sequelize,
        transaction: t,
        namespace: 'conversationWrites',
        id: args.conversationId,
      });

      const position = await resolveMessagePosition({
        conversationId: args.conversationId,
        position: args.position,
        transaction: t,
      });

      const [message] = await writeMessageRows({
        rows: [{ ...messageColumns(args), position }],
        transaction: t,
        documentGone: () => {
          return notFound({ noun: 'Document', id: args.document.publicId });
        },
      });
      await args.within?.(t);
      return args.announce({ message, transaction: t });
    });
  } catch (error) {
    if (!isUniqueViolationOf({ error, index: POSITION_INDEX })) throw error;
    log(
      'insertMessage: conversationId=%d position taken outside the lock',
      args.conversationId
    );
    throw new DomainError(
      'CONVERSATION_POSITION_CONFLICT',
      'Another write took this message position at the same time; nothing was written.'
    );
  }
};
