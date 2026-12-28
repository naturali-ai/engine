import createDebug from 'debug';

import { db } from '../db';
import { deleteActor } from './actorDeletion';
import { eraseConversations } from './addressActor';
import { findAddress } from './channelConversations';
import type { ChannelLinkRow } from './channelLinks';
import type { Transaction } from './dbTransaction';
import { loggableError } from './loggableError';

/** Erases what an address held before its link, as its person was told. */

const log = createDebug('naturali-engine:channel-links');

const BATCH_LIMIT = 100;

/** The minted actor, unless an address was given it as its own since. */
const deleteMinted = async (args: {
  projectId: number;
  publicId: string;
}): Promise<void> => {
  const actor = await db.Actor.findOne({
    where: args,
    attributes: ['id', 'publicId'],
  });
  if (!actor) return;
  const speaking = await db.Address.count({ where: { actorId: actor.id } });
  if (speaking === 0) await deleteActor({ id: actor.publicId });
};

const isLinked = (args: {
  address: { actorId: number | null } | null;
  link: ChannelLinkRow;
}): boolean => {
  const { address, link } = args;
  return address !== null && address.actorId === link.actorId;
};

/**
 * Erases what a `binding` link has left, once: whoever comes second waits, and
 * finds nothing left, so what the account says there since is kept. Resolves
 * whether the address still speaks as the link's actor.
 */
export const eraseHeld = async (link: ChannelLinkRow): Promise<boolean> => {
  const { projectId } = link;
  return db.sequelize.transaction(async (transaction: Transaction) => {
    await link.reload({ transaction, lock: true });
    const address = await findAddress({
      projectId,
      identifier: link.identifier ?? '',
    });
    // Released, moved or deleted meanwhile, each of which erased the chat.
    const linked = link.actorId !== null && isLinked({ address, link });
    if (linked && address && link.erases) {
      await eraseConversations({ row: address, minted: [] });
    }
    const minted = link.mintedActorPublicId;
    if (minted !== null) await deleteMinted({ projectId, publicId: minted });
    await link.update(
      { erases: false, mintedActorPublicId: null },
      { transaction }
    );
    log('eraseHeld: link=%d linked=%s', link.id, linked);
    return linked;
  });
};

/** Whether the yes is still to be handled, which ends the link by itself. */
const awaitsItsYes = async (link: ChannelLinkRow): Promise<boolean> => {
  const waiting = await db.ChannelInbound.count({
    where: { id: link.confirmedInboundId, status: 'pending' },
  });
  return waiting > 0;
};

/**
 * Ends each `binding` link nothing else will: its yes was given up or erased.
 * One that fails is left for the next sweep.
 */
export const finishAbandonedLinks = async (): Promise<number> => {
  const links = await db.ActorChannelLink.findAll({
    where: { status: 'binding' },
    order: [['id', 'ASC']],
    limit: BATCH_LIMIT,
  });
  let finished = 0;
  for (const link of links) {
    if (await awaitsItsYes(link)) continue;
    try {
      await eraseHeld(link);
      await link.update({ status: 'spent' });
      finished += 1;
    } catch (error) {
      log('finishAbandonedLinks: link=%d %o', link.id, loggableError(error));
    }
  }
  return finished;
};
