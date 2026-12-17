import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { actors } from './actors';
import { deleteConversation } from './conversations';
import { destroyConversationMessage } from './conversationTurnDocuments';
import { deleteMemory } from './memories';
import { deleteOauthConnection } from './oauthConnections';
import { deletePlaybookCase } from './playbookCases';
import { dependentCases } from './playbookCaseUpstreams';
import { removeSession } from './sessions';

/**
 * Deleting an actor takes everything that belongs to the person with it. Every
 * model column naming an actor states its fate in `ACTOR_REFERENCES`;
 * `tests/harness/actorReferences.test.mjs` fails on a column missing here.
 */

const log = createDebug('naturali-engine:actorDeletion');

export type ActorRemovals = {
  playbook_cases: number;
  /** Sessions, each with its conversation and messages. */
  sessions: number;
  /** Conversations naming the actor that are no session's. */
  conversations: number;
  /** The actor's messages in conversations that are not theirs. */
  messages: number;
  memories: number;
  oauth_connections: number;
  actor_tokens: number;
  identities: number;
};

type ActorReference =
  /** Deleted by a step below, counted under `reported`. */
  | { fate: 'deleted'; reported: keyof ActorRemovals }
  /** Goes with the actor row through its `CASCADE` foreign key. */
  | { fate: 'cascades'; reported?: keyof ActorRemovals }
  /** Its pointer to the actor is cleared; the row stays. */
  | { fate: 'cleared' }
  /** Stays as a record of the project's operation, not the person's data. */
  | { fate: 'kept'; why: string };

/** Every model column naming an actor, keyed `Model.column`. */
export const ACTOR_REFERENCES: Record<string, ActorReference> = {
  'PlaybookCase.actorId': { fate: 'deleted', reported: 'playbook_cases' },
  'Session.actorId': { fate: 'deleted', reported: 'sessions' },
  'Conversation.actorId': { fate: 'deleted', reported: 'conversations' },
  'ConversationMessage.actorId': { fate: 'deleted', reported: 'messages' },
  'Memory.actorId': { fate: 'deleted', reported: 'memories' },
  'OauthConnection.actorId': {
    fate: 'deleted',
    reported: 'oauth_connections',
  },
  'ActorToken.actorId': { fate: 'cascades', reported: 'actor_tokens' },
  'ActorIdentity.actorId': { fate: 'cascades', reported: 'identities' },
  'OauthSignInCode.actorId': { fate: 'cascades' },
  'Document.pendingActorId': { fate: 'cleared' },
  'Generation.startedByActorId': { fate: 'cleared' },
  'UsageEvent.actorId': { fate: 'cleared' },
  'UsageEvent.actorPublicId': {
    fate: 'kept',
    why: 'a metered event keeps whom it served for billing',
  },
  'ExceptionItem.actorId': {
    fate: 'kept',
    why: 'an operator failure record; the id names no actor once deleted',
  },
};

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

export const deleteActor = async (args: {
  id: string;
}): Promise<{ id: string; removed: ActorRemovals }> => {
  log('deleteActor: id=%s', args.id);
  const actor = await actors.getByPublicId({ id: args.id });
  const actorDbId = actor.id as number;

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
    await destroyConversationMessage({ message });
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
  };
  log('deleteActor: id=%s removed=%o', args.id, removed);
  return { id: args.id, removed };
};
