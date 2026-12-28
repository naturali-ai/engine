import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import { deleteConversation } from './conversations';
import { destroyConversationMessage } from './conversationTurnDocuments';
import { deleteOauthConnection } from './oauthConnections';
import { removeSession } from './sessions';

/**
 * What an actor's row says or signs in with, deleted by the row's id: for its
 * deletion (`actorDeletion.ts`) and for the queue item of a union
 * (`actorUnionWorker.ts`). Each finds nothing on a repeat.
 */

type OfActor = { actorDbId: number };

/**
 * What was said as the actor, and how many of each kind went. `sparing`
 * leaves the conversations a turn is answering now, for a later call.
 */
export const eraseConversations = async (
  args: OfActor & { sparing: 'none' | 'answering' }
) => {
  const where = { actorId: args.actorDbId };
  const all = await db.Session.findAll({ where });
  const spared = all.filter((session) => {
    return args.sparing === 'answering' && session.generatingAt !== null;
  });
  const sessions = all.filter((session) => {
    return !spared.includes(session);
  });
  for (const session of sessions) await removeSession({ session });

  const outside = {
    [Op.notIn]: spared.map((session) => {
      return session.conversationId;
    }),
  };
  const conversations = await db.Conversation.findAll({
    where: { ...where, id: outside },
    attributes: ['publicId'],
  });
  for (const conversation of conversations) {
    await deleteConversation({ id: conversation.publicId });
  }

  const messages = await db.ConversationMessage.findAll({
    where: { ...where, conversationId: outside },
  });
  for (const message of messages) {
    await destroyConversationMessage({ message, announce: null });
  }
  return {
    sessions: sessions.length,
    conversations: conversations.length,
    messages: messages.length,
  };
};

/** Revokes and deletes the actor's connections; how many. */
export const eraseOauthConnections = async (args: OfActor): Promise<number> => {
  const connections = await db.OauthConnection.findAll({
    where: { actorId: args.actorDbId },
    attributes: ['publicId'],
  });
  for (const connection of connections) {
    await deleteOauthConnection({ id: connection.publicId });
  }
  return connections.length;
};
