import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { notFound } from '../errors';
import { eraseConversations, eraseOauthConnections } from './actorErasure';
import { countOwnedActors } from './actorOwner';
import type { ACTOR_REFERENCES } from './actorReferences';
import { findActorAsNamed, signpostsAmong } from './actorResolution';
import { detachAddress } from './channelErasure';
import type { Transaction } from './dbTransaction';
import { deleteMemory } from './memories';
import { deletePlaybookCase } from './playbookCases';
import { dependentCases } from './playbookCaseUpstreams';
import type { OwnStoredError } from './storedError';
import {
  type ActiveSubscriptions,
  assertNoBlocker,
  findRenewalBlocker,
} from './subscriptionRenewals';

/** Deleting an actor takes everything that belongs to the person with it. */

const log = createDebug('naturali-engine:actorDeletion');

/** A count for every kind `ACTOR_REFERENCES` reports, so none goes unreported. */
export type ActorRemovals = Record<
  Extract<
    (typeof ACTOR_REFERENCES)[keyof typeof ACTOR_REFERENCES],
    { reported: string }
  >['reported'],
  number
>;

/**
 * The actor's cases, each after every case reading it as upstream. A case
 * reads only its own actor's cases (`readCaseBindings`), so every
 * dependent is in the set.
 */
const casesInDeletionOrder = async (args: { actorDbId: number }) => {
  const rows = await db.PlaybookCase.findAll({
    where: { actorId: args.actorDbId },
    attributes: ['id', 'publicId'],
  });
  const byId = new Map(
    rows.map((row) => {
      return [row.id as number, row.publicId];
    })
  );
  const ordered: string[] = [];
  const visited = new Set<number>();
  const visit = async (caseDbId: number): Promise<void> => {
    if (visited.has(caseDbId)) return;
    visited.add(caseDbId);
    for (const dependent of await dependentCases({ caseDbId })) {
      await visit(dependent.id);
    }
    ordered.push(byId.get(caseDbId) as string);
  };
  for (const caseDbId of byId.keys()) await visit(caseDbId);
  return ordered;
};

/**
 * Deletes the addresses the actor speaks as, with their conversations on every
 * channel, and those it was minted for. What other people of those
 * conversations left is erased after them (`channelEraser.ts`).
 */
const eraseChannelData = async (args: { actorDbId: number }) => {
  const { actorDbId } = args;
  const rows = await db.Address.findAll({
    where: { actorId: actorDbId },
    attributes: ['id'],
  });
  let addresses = 0;
  let conversations = 0;
  for (const row of rows) {
    await db.sequelize.transaction(async (transaction: Transaction) => {
      const address = await db.Address.findOne({
        where: { id: row.id as number, actorId: actorDbId },
        transaction,
        lock: transaction.LOCK.NO_KEY_UPDATE,
      });
      // Another actor's since, or deleted.
      if (!address) return;
      conversations += await detachAddress({
        address,
        deletingActorDbId: actorDbId,
        transaction,
      });
      await address.destroy({ transaction });
      addresses += 1;
    });
  }
  const own = await db.ChannelConversation.destroy({
    where: { actorId: actorDbId },
  });
  return { addresses, channel_conversations: conversations + own };
};

const total = (removals: ActorRemovals[]): ActorRemovals => {
  return removals.reduce((sum, one) => {
    for (const kind of Object.keys(one) as (keyof ActorRemovals)[]) {
      sum[kind] += one[kind];
    }
    return sum;
  });
};

/** Deletes this very row, whatever its id leads to, and what belongs to it. */
export const removeActor = async (args: {
  actor: InstanceType<(typeof db)['Actor']>;
}): Promise<ActorRemovals> => {
  const { actor } = args;
  const actorDbId = actor.id as number;
  // Those joined into it go first, with what is still on each.
  const joined: ActorRemovals[] = [];
  for (const signpost of await db.Actor.findAll({
    where: { mergedIntoId: actorDbId },
  })) {
    joined.push(await removeActor({ actor: signpost }));
  }

  const channelData = await eraseChannelData({ actorDbId });

  const cases = await casesInDeletionOrder({ actorDbId });
  for (const id of cases) await deletePlaybookCase({ id });

  const said = await eraseConversations({ actorDbId, sparing: 'none' });

  const memories = await db.Memory.findAll({
    where: { actorId: actorDbId },
    attributes: ['publicId'],
  });
  for (const memory of memories) await deleteMemory({ id: memory.publicId });

  const connections = await eraseOauthConnections({ actorDbId });

  await db.Document.update(
    { pendingActorId: null },
    { where: { pendingActorId: { [Op.eq]: actor.publicId } } }
  );

  const actorTokens = await db.ActorToken.count({
    where: { actorId: actorDbId },
  });
  const identities = await db.ActorIdentity.count({
    where: { actorId: actorDbId },
  });
  // One joined into another meanwhile stays, for its id to lead there.
  await db.Actor.destroy({
    where: { id: actorDbId, mergedIntoId: actor.mergedIntoId },
  });

  const removed: ActorRemovals = {
    playbook_cases: cases.length,
    ...said,
    memories: memories.length,
    oauth_connections: connections,
    actor_tokens: actorTokens,
    identities,
    ...channelData,
  };
  return total([removed, ...joined]);
};

/**
 * Why deleting through this id is refused, or `null` when it is not: an actor
 * joined into another is deleted only through the id of the one that stays,
 * an owner only once what it owns is deleted, and a subscriber once nothing
 * renews for it.
 */
export const findActorDeletionBlocker = async (args: {
  id: string;
  activeSubscriptions?: ActiveSubscriptions;
}): Promise<OwnStoredError | null> => {
  const into = (await signpostsAmong([args.id])).get(args.id);
  if (into) {
    return {
      code: 'ACTOR_JOINED',
      message: `Actor '${args.id}' was joined into actor '${into.id}' and is not deleted through its own id.`,
      meta: { actor_id: into.id },
    };
  }
  const actor = await findActorAsNamed({ id: args.id });
  if (!actor) return null;
  const actorDbId = actor.id as number;
  const owned = await countOwnedActors({ actorDbId });
  if (owned > 0) {
    return {
      code: 'ACTOR_OWNS_ACTORS',
      message: `Actor '${args.id}' owns ${owned} actor(s) and is deleted once they are.`,
      meta: { owned },
    };
  }
  if (args.activeSubscriptions === 'delete') return null;
  return findRenewalBlocker({
    label: `Actor '${args.id}'`,
    subscriber: { actorDbId },
  });
};

/** `named` is the id as the caller gave it, never the one it leads to. */
export const deleteActor = async (args: {
  named: string;
  activeSubscriptions?: ActiveSubscriptions;
}): Promise<{ id: string; removed: ActorRemovals }> => {
  const { named, activeSubscriptions } = args;
  // Read ahead of the check: one joined after it is a row a union emptied, and
  // `removeActor` leaves that in place.
  const actor = await findActorAsNamed({ id: named });
  if (!actor) throw notFound({ noun: 'Actor', id: named });
  assertNoBlocker(
    await findActorDeletionBlocker({ id: named, activeSubscriptions })
  );
  const removed = await removeActor({ actor });
  log('deleteActor: id=%s removed=%o', named, removed);
  return { id: named, removed };
};
