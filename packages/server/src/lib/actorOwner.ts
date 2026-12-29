import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { findActor, followActor } from './actorResolution';
import { lockActors } from './actorUnionMoves';
import type { Transaction } from './dbTransaction';

/**
 * An actor's owner (`Actor.ownerId`): an actor of the same project, one level
 * deep, written by the app's server only. Every write locks both actors, as a
 * union does (`lib/actorUnion.ts`), so two writes at once, or a write and a
 * union, are judged one after the other.
 */

const log = createDebug('naturali-engine:actorOwner');

const byAppServer = Symbol('owner write');

/** A write of `owner_actor_id`; only `ownerWrite` makes one. */
export type OwnerWrite = {
  readonly [byAppServer]: true;
  /** The owner's public id; `null` clears it. */
  readonly ownerId: string | null;
};

/** Refuses a request serving an actor, whatever its policies grant. */
export const ownerWrite = (args: {
  servedActor: string | null;
  ownerId: string | null;
}): OwnerWrite => {
  if (args.servedActor !== null) {
    throw new DomainError(
      'ACTOR_OWNER_WRITE_REFUSED',
      "A request serving an actor does not write an actor's owner_actor_id."
    );
  }
  return { [byAppServer]: true, ownerId: args.ownerId };
};

type ActorRow = InstanceType<(typeof db)['Actor']>;

const nested = (reason: 'owner_owned' | 'actor_owns' | 'self') => {
  return new DomainError(
    'ACTOR_OWNER_NESTED',
    'An owned actor owns no other, and an owner is owned by none.',
    { reason }
  );
};

const ownerNotFound = (id: string) => {
  return new DomainError(
    'ACTOR_NOT_FOUND',
    `Actor '${id}' not found in the actor's project.`
  );
};

/** Both rows, locked, neither a signpost: a union met meanwhile is followed. */
const lockPair = async (args: {
  actor: ActorRow;
  ownerId: string;
  transaction: Transaction;
}): Promise<{ actor: ActorRow; owner: ActorRow }> => {
  const { transaction } = args;
  let actor: ActorRow | null = args.actor;
  for (;;) {
    const owner = await findActor({
      where: { publicId: args.ownerId, projectId: actor.projectId },
      transaction,
    });
    if (!owner) throw ownerNotFound(args.ownerId);
    const publicIds = [actor.publicId, owner.publicId];
    await lockActors({ publicIds, transaction });
    const lockedRow = (id: number) => {
      return db.Actor.findByPk(id, {
        transaction,
        rejectOnEmpty: true,
      });
    };
    const lockedActor = await lockedRow(actor.id as number);
    const lockedOwner = await lockedRow(owner.id as number);
    if (!lockedActor.mergedIntoId && !lockedOwner.mergedIntoId) {
      return { actor: lockedActor, owner: lockedOwner };
    }
    log('lockPair: a union moved %s', publicIds);
    actor = await followActor(
      await db.Actor.findByPk(actor.id as number, { transaction })
    );
    if (!actor) throw ownerNotFound(args.ownerId);
  }
};

/** Sets or clears the actor's owner, in the caller's transaction. */
export const writeActorOwner = async (args: {
  actor: ActorRow;
  write: OwnerWrite;
  transaction: Transaction;
}): Promise<void> => {
  const { transaction } = args;
  const { ownerId } = args.write;
  log('writeActorOwner: actor=%s owner=%s', args.actor.publicId, ownerId);
  if (ownerId === null) {
    await db.Actor.update(
      { ownerId: null },
      { where: { id: args.actor.id as number }, transaction }
    );
    return;
  }
  const { actor, owner } = await lockPair({ ...args, ownerId, transaction });
  if (owner.id === actor.id) throw nested('self');
  if (owner.ownerId !== null) throw nested('owner_owned');
  const owned = await db.Actor.count({
    where: { ownerId: actor.id as number },
    transaction,
  });
  if (owned > 0) throw nested('actor_owns');
  await actor.update({ ownerId: owner.id as number }, { transaction });
};

/** How many actors the actor owns. */
export const countOwnedActors = (args: {
  actorDbId: number;
}): Promise<number> => {
  return db.Actor.count({ where: { ownerId: args.actorDbId } });
};
