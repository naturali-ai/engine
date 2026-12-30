import { db } from 'src/db';
import { lockForTransaction } from 'src/lib/advisoryLocks';

import { pollUntil } from './poll';

/**
 * Runs `store`, a path that stores a turn's reply once the turn settles, with
 * the turn's reply stored and deleted between the two: the conversation's
 * write lock holds the path's write until the turn reads as such.
 */
export const deleteReplyBeforeStore = async <T>(args: {
  conversationId: string;
  generationId: string;
  store: () => PromiseLike<T>;
}): Promise<PromiseSettledResult<T>> => {
  const conversation = await db.Conversation.findOne({
    where: { publicId: args.conversationId },
    rejectOnEmpty: true,
  });
  const holding = await db.sequelize.transaction();
  try {
    await lockForTransaction({
      sequelize: db.sequelize,
      transaction: holding,
      namespace: 'conversationWrites',
      id: conversation.id as number,
    });
    const storing = Promise.allSettled([args.store()]);
    await pollUntil({
      read: async () => {
        const generation = await db.Generation.findOne({
          where: { publicId: args.generationId },
          attributes: ['status'],
          rejectOnEmpty: true,
        });
        return generation.status;
      },
      done: (status) => {
        return status === 'completed';
      },
    });
    // What a reply stored and then deleted leaves: no reply, none pending.
    await db.Generation.update(
      { replyPending: false },
      { where: { publicId: args.generationId } }
    );
    await holding.commit();
    const [stored] = await storing;
    return stored;
  } catch (error) {
    await holding.rollback().catch(() => {});
    throw error;
  }
};

/** The replies stored in the conversation for the turn. */
export const repliesOf = (generationId: string) => {
  return db.ConversationMessage.count({
    where: { generationPublicId: generationId },
  });
};
