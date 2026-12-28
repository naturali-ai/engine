import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import { DomainError } from '../errors';
import { findActor } from './actorResolution';
import type { Transaction } from './dbTransaction';

/**
 * Whom an address speaks as: an actor of the caller's own, or one minted for
 * it, which goes with its conversations when the address changes hands.
 */

/** Refuses an actor an address or a conversation minted, which deletes it. */
export const assertNotMinted = async (args: {
  actorDbId: number;
  actorId: string;
  /** The address being written, whose own minted actor it may keep. */
  addressDbId?: number;
  transaction?: Transaction;
}): Promise<void> => {
  const { actorDbId, addressDbId, transaction } = args;
  const minted =
    (await db.Address.count({
      where: {
        actorId: actorDbId,
        actorBound: false,
        ...(addressDbId !== undefined && { id: { [Op.ne]: addressDbId } }),
      },
      transaction,
    })) +
    (await db.ChannelConversation.count({
      where: { actorId: actorDbId },
      transaction,
    }));
  if (minted > 0) {
    throw new DomainError(
      'ACTOR_MINTED_FOR_ADDRESS',
      `Actor '${args.actorId}' was created for another address, which deletes it with its conversations.`
    );
  }
};

/** The project's actor a caller may bind, which no address or conversation minted. */
export const bindableActor = async (args: {
  projectId: number;
  actorId: string;
  addressDbId?: number;
}): Promise<number> => {
  const actor = await findActor({
    where: { publicId: args.actorId, projectId: args.projectId },
    attributes: ['id'],
  });
  if (!actor) {
    throw new DomainError(
      'ACTOR_NOT_FOUND',
      `Actor '${args.actorId}' not found in this project.`
    );
  }
  const actorDbId = actor.id as number;
  await assertNotMinted({ ...args, actorDbId });
  return actorDbId;
};
