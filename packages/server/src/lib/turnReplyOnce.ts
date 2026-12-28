/**
 * A conversation turn's reply is stored once, whichever path stores it: the
 * turn's own process, a resumed turn, or a recovery after that process died.
 */
import { db } from '../db';
import {
  conversationMessageIncludes,
  type ConversationMessageRow,
  mapMessage,
} from './conversationMessages';
import type { Transaction } from './dbTransaction';

type TurnReply = { conversationId: number; generationId: string };

/** Rolls the reply's transaction back: another write stored the reply first. */
class ReplyAlreadyStored extends Error {}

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
 * lock, so of two writers of one turn's reply the second rolls back. Clears
 * the turn's pending reply with the write.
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
  // Silent: the flag is not on the wire, so clearing it leaves `updated_at` as
  // the completed generation's events carry it.
  await db.Generation.update(
    { replyPending: false },
    {
      where: { publicId: args.generationId },
      transaction: args.transaction,
      silent: true,
    }
  );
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
