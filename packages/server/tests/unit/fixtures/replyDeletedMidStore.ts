import { db } from 'src/db';
import { lockForTransaction } from 'src/lib/advisoryLocks';

import { pollUntil } from './poll';

/**
 * Runs `store`, a path that stores a turn's reply once the turn settles, with
 * `meanwhile` run between the two: the conversation's write lock holds the
 * path's write until the turn has settled and `meanwhile` has run. The turn is
 * `generationId`, else the conversation's latest.
 */
export const stallStoreAfterSettle = async <T>(args: {
  conversationId: string;
  generationId?: string;
  store: () => PromiseLike<T>;
  meanwhile: () => Promise<unknown>;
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
          where: args.generationId
            ? { publicId: args.generationId }
            : { conversationId: conversation.id },
          attributes: ['status'],
          order: [['id', 'DESC']],
        });
        return generation?.status;
      },
      done: (status) => {
        return status === 'completed';
      },
    });
    await args.meanwhile();
    await holding.commit();
    const [stored] = await storing;
    return stored;
  } catch (error) {
    await holding.rollback().catch(() => {});
    throw error;
  }
};

/**
 * Runs `store` with the turn's reply stored and deleted between the turn
 * settling and the store.
 */
export const deleteReplyBeforeStore = <T>(args: {
  conversationId: string;
  generationId: string;
  store: () => PromiseLike<T>;
}): Promise<PromiseSettledResult<T>> => {
  return stallStoreAfterSettle({
    ...args,
    meanwhile: () => {
      // What a reply stored and then deleted leaves: no reply, marked stored.
      return db.Generation.update(
        { replyPending: false, replyStored: true },
        { where: { publicId: args.generationId } }
      );
    },
  });
};

/** The replies stored in the conversation for the turn. */
export const repliesOf = (generationId: string) => {
  return db.ConversationMessage.count({
    where: { generationPublicId: generationId },
  });
};
