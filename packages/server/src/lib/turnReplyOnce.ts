/**
 * A conversation turn's reply is stored once, whichever path stores it: the
 * turn's own process, a resumed turn, or a recovery after that process died.
 */
import { db } from '../db';
import { DomainError } from '../errors';
import {
  conversationMessageIncludes,
  type ConversationMessageRow,
  mapMessage,
} from './conversationMessages';
import type { Transaction } from './dbTransaction';

type TurnReply = { conversationId: number; generationId: string };

/** Rolls the reply's transaction back: another write stored the reply first. */
class ReplyAlreadyStored extends Error {}

/** The turn answered already, and the reply it stored is gone. */
export const answerNoLongerStored = (generationId: string) => {
  return new DomainError(
    'GENERATION_CONTENT_UNAVAILABLE',
    `Generation '${generationId}' answered this request already, and what it answered is no longer stored.`,
    { generation_id: generationId }
  );
};

/** The reply the turn stored in its conversation, as a repeat answers it. */
const findStoredReply = async (args: TurnReply) => {
  const row: ConversationMessageRow | null =
    await db.ConversationMessage.findOne({
      where: {
        conversationId: args.conversationId,
        generationPublicId: args.generationId,
      },
      include: conversationMessageIncludes(),
    });
  return row ? { ...(await mapMessage(row)), idempotent: true as const } : null;
};

/**
 * Runs in the transaction that writes the reply, under the conversation's write
 * lock, so of two writers of one turn's reply the second rolls back. Marks the
 * turn's reply stored with the write; a turn that stored one and saw it
 * deleted since is refused.
 */
const claimTurnReply = async (
  args: TurnReply & { transaction: Transaction }
): Promise<void> => {
  const written = await db.ConversationMessage.count({
    where: {
      conversationId: args.conversationId,
      generationPublicId: args.generationId,
    },
    transaction: args.transaction,
  });
  if (written > 1) throw new ReplyAlreadyStored();
  // Silent: neither flag is on the wire, so setting them leaves `updated_at` as
  // the completed generation's events carry it.
  const [marked] = await db.Generation.update(
    { replyPending: false, replyStored: true },
    {
      where: { publicId: args.generationId, replyStored: false },
      transaction: args.transaction,
      silent: true,
    }
  );
  if (marked > 0) return;
  const recorded = await db.Generation.count({
    where: { publicId: args.generationId },
    transaction: args.transaction,
  });
  if (recorded > 0) throw answerNoLongerStored(args.generationId);
};

/**
 * Writes the turn's reply with `write`, which runs `claim` in the reply's
 * transaction, unless a reply is stored: then it answers that one.
 */
export const storeReplyOnce = async <Written>(
  args: TurnReply & {
    write: (
      claim: (transaction: Transaction) => Promise<void>
    ) => Promise<Written>;
  }
) => {
  const stored = await findStoredReply(args);
  if (stored) return stored;
  const claim = (transaction: Transaction) => {
    return claimTurnReply({ ...args, transaction });
  };
  return args.write(claim).catch(async (error: unknown) => {
    if (!(error instanceof ReplyAlreadyStored)) throw error;
    return (await findStoredReply(args)) ?? Promise.reject(error);
  });
};
