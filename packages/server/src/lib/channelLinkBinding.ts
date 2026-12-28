import createDebug from 'debug';

import { db } from '../db';
import { uniteActors } from './actorUnion';
import { lockActors } from './actorUnionMoves';
import { detachAddress } from './channelErasure';
import { type ChannelLinkRow, isOver, type Stated } from './channelLinks';
import { isReportedBefore, type Routing } from './channelRoutingSteps';
import type { AddressRow } from './channelTurnRecord';
import type { Transaction } from './dbTransaction';
import { hasConnectedAccount } from './oauthConnectionStatus';

/**
 * What a yes writes: the address becomes the account's, what was said from it
 * is detached, and the actor created for it is joined into the account or
 * erased, as the link says. All of it in the caller's transaction, or none.
 */

const log = createDebug('naturali-engine:channel-links');

/** Whether a person bound the address to someone else, who alone releases it. */
export const heldByAnother = (args: {
  address: AddressRow | null;
  actorDbId: number;
}): boolean => {
  const { address } = args;
  if (!address || address.actorId === null || !address.actorBound) return false;
  return address.actorId !== args.actorDbId;
};

type Contact = { id: number; publicId: string };

/**
 * The actor created for the address; `null` when it has none, or speaks as one
 * a person gave it, whose data no link touches.
 */
export const mintedActorOf = async (args: {
  address: AddressRow | null;
  transaction: Transaction;
}): Promise<Contact | null> => {
  const { address, transaction } = args;
  if (!address || address.actorId === null || address.actorBound) return null;
  const actor = await db.Actor.findByPk(address.actorId, {
    attributes: ['id', 'publicId'],
    transaction,
  });
  return actor && { id: actor.id as number, publicId: actor.publicId };
};

/** What the contact has that the question must speak of. */
export const holdingsOf = async (args: {
  contact: Contact | null;
  transaction: Transaction;
}): Promise<Stated> => {
  const { contact, transaction } = args;
  if (!contact) return { cases: false, connections: false };
  const where = { actorId: contact.id };
  const saved =
    (await db.PlaybookCase.count({ where, transaction })) +
    (await db.Memory.count({ where, transaction }));
  const connections = await hasConnectedAccount({
    actorDbId: contact.id,
    transaction,
  });
  return { cases: saved > 0, connections };
};

/** Whether a yes would move or erase what the question did not speak of. */
const holdsUnstated = async (args: {
  contact: Contact | null;
  link: ChannelLinkRow;
  transaction: Transaction;
}): Promise<boolean> => {
  const { link } = args;
  const { cases, connections } = await holdingsOf(args);
  return (
    (cases && !link.casesStated) || (connections && !link.connectionsStated)
  );
};

/** Thrown out of the transaction, so what was written beside the union goes too. */
export class CasesNotMoved extends Error {}

type Binding = Routing & {
  link: ChannelLinkRow;
  address: AddressRow;
  transaction: Transaction;
};

/**
 * Locks the account and the contact before anything else of theirs, as a union
 * does: two links into one account wait for each other, and no case is begun
 * between what is read here and the commit.
 */
const lockBoth = async (
  args: Binding
): Promise<{ account: string; contact: Contact | null } | null> => {
  const { link, transaction } = args;
  const account = await db.Actor.findByPk(link.actorId, {
    attributes: ['publicId'],
    transaction,
  });
  if (!account) return null;
  const contact = await mintedActorOf(args);
  const publicIds = [account.publicId, ...(contact ? [contact.publicId] : [])];
  await lockActors({ publicIds, transaction });
  return { account: account.publicId, contact };
};

/** The address as locked, whose own actor is the one locked before it. */
const lockAddressOf = async (
  args: Binding & { contact: Contact | null }
): Promise<{ address: AddressRow; contact: Contact | null }> => {
  const { transaction } = args;
  const address = await db.Address.findByPk(args.address.id as number, {
    transaction,
    lock: transaction.LOCK.NO_KEY_UPDATE,
    rejectOnEmpty: true,
  });
  const contact = await mintedActorOf({ address, transaction });
  if (contact && contact.id !== args.contact?.id) {
    // The event is handled again, with the actor the address has now.
    throw new Error('an actor was created for the address as it was linked');
  }
  return { address, contact };
};

/** The link as locked, while it may still be answered, and by this message. */
const lockLink = async (args: Binding): Promise<ChannelLinkRow | null> => {
  const link = await db.ActorChannelLink.findByPk(args.link.id as number, {
    transaction: args.transaction,
    lock: true,
  });
  if (link?.status !== 'confirming' || isOver(link)) return null;
  return (await isReportedBefore(args)) ? null : link;
};

/** Joins the contact into the account, or undoes everything beside it. */
const bringCases = async (args: {
  contact: Contact;
  account: string;
  transaction: Transaction;
}): Promise<void> => {
  const union = await uniteActors({
    from: args.contact.publicId,
    into: args.account,
    shape: 'chat',
    transaction: args.transaction,
  });
  if (union.status === 'refused') throw new CasesNotMoved(union.reason);
};

/**
 * Gives the address the link's actor, unless the actor, the link or the address
 * moved on, or the yes is a message already handled, told again as another
 * event. `unstated` when the contact has what the question did not speak of.
 */
export const bindAddress = async (
  args: Binding
): Promise<'linked' | 'held' | 'gone' | 'unstated'> => {
  const { transaction } = args;
  const locked = await lockBoth(args);
  const link = locked && (await lockLink(args));
  if (!link) return 'gone';
  const { account } = locked;
  const { actorId } = link;
  const { address, contact } = await lockAddressOf({ ...args, ...locked });
  if (heldByAnother({ address, actorDbId: actorId })) return 'held';
  if (await holdsUnstated({ contact, link, transaction })) return 'unstated';
  if (address.actorId !== actorId) {
    await detachAddress({ address, transaction });
  }
  await address.update({ actorId, actorBound: true }, { transaction });
  log('bindAddress: link=%d address=%s', link.id, address.publicId);
  if (contact && link.bringCases) {
    await bringCases({ contact, account, transaction });
  }
  return 'linked';
};
