import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import { DomainError } from '../errors';
import { findActor } from './actorResolution';
import type { Transaction } from './dbTransaction';

/**
 * Whom an address speaks as: an actor of the caller's own, or one minted for
 * it, which goes with its conversations when the address changes hands.
 */

/** Whether an address minted the actor: it speaks for a chat, not an account. */
export const isMintedForAddress = async (args: {
  actorDbId: number;
  /** An address left out, whose own minted actor does not count. */
  exceptAddressDbId?: number;
  transaction?: Transaction;
}): Promise<boolean> => {
  const { actorDbId, exceptAddressDbId, transaction } = args;
  const addresses = await db.Address.count({
    where: {
      actorId: actorDbId,
      actorBound: false,
      ...(exceptAddressDbId !== undefined && {
        id: { [Op.ne]: exceptAddressDbId },
      }),
    },
    transaction,
  });
  return addresses > 0;
};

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
    (await isMintedForAddress({
      actorDbId,
      exceptAddressDbId: addressDbId,
      transaction,
    })) ||
    (await db.ChannelConversation.count({
      where: { actorId: actorDbId },
      transaction,
    })) > 0;
  if (minted) {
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
