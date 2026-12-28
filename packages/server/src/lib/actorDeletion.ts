import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import type { ACTOR_REFERENCES } from './actorReferences';
import { actors } from './actors';
import { detachAddress } from './channelErasure';
import { deleteConversation } from './conversations';
import { destroyConversationMessage } from './conversationTurnDocuments';
import type { Transaction } from './dbTransaction';
import { deleteMemory } from './memories';
import { deleteOauthConnection } from './oauthConnections';
import { deletePlaybookCase } from './playbookCases';
import { dependentCases } from './playbookCaseUpstreams';
import { removeSession } from './sessions';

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

export const deleteActor = async (args: {
  id: string;
}): Promise<{ id: string; removed: ActorRemovals }> => {
  log('deleteActor: id=%s', args.id);
  const actor = await actors.getByPublicId({ id: args.id });
  const actorDbId = actor.id as number;

  const channelData = await eraseChannelData({ actorDbId });

  const cases = await casesInDeletionOrder({ actorDbId });
  for (const id of cases) await deletePlaybookCase({ id });

  const sessions = await db.Session.findAll({ where: { actorId: actorDbId } });
  for (const session of sessions) await removeSession({ session });

  const conversations = await db.Conversation.findAll({
    where: { actorId: actorDbId },
    attributes: ['publicId'],
  });
  for (const conversation of conversations) {
    await deleteConversation({ id: conversation.publicId });
  }

  const messages = await db.ConversationMessage.findAll({
    where: { actorId: actorDbId },
  });
  for (const message of messages) {
    await destroyConversationMessage({ message, announce: null });
  }

  const memories = await db.Memory.findAll({
    where: { actorId: actorDbId },
    attributes: ['publicId'],
  });
  for (const memory of memories) await deleteMemory({ id: memory.publicId });

  const connections = await db.OauthConnection.findAll({
    where: { actorId: actorDbId },
    attributes: ['publicId'],
  });
  for (const connection of connections) {
    await deleteOauthConnection({ id: connection.publicId });
  }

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
  await actor.destroy();

  const removed: ActorRemovals = {
    playbook_cases: cases.length,
    sessions: sessions.length,
    conversations: conversations.length,
    messages: messages.length,
    memories: memories.length,
    oauth_connections: connections.length,
    actor_tokens: actorTokens,
    identities,
    ...channelData,
  };
  log('deleteActor: id=%s removed=%o', args.id, removed);
  return { id: args.id, removed };
};
