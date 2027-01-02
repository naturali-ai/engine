import createDebug from 'debug';

import { db } from '../db';
import { removeActor } from './actorDeletion';
import { countOwnedActors } from './actorOwner';
import { findActorAsNamed } from './actorResolution';
import type { ErasurePayload } from './channelErasure';
import type { QueueItem } from './queue';
import { removeSession } from './sessions';
import { findRenewalBlocker } from './subscriptionRenewals';
import {
  releaseConversationDirectory,
  releaseSystemFiles,
} from './systemFileRelease';

/**
 * Deletes what `channelErasure.ts` detached, naming each thing: what is said
 * since is in none of them. Run again, it goes on with what is left.
 */

const log = createDebug('naturali-engine:channelErasure');

const idsOf = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.map(String);
  throw new Error('an erasure names no list of what it erases');
};

const payloadOf = (item: QueueItem): ErasurePayload => {
  const { actors, channel, conversations, project_id, sessions } = item.payload;
  return {
    project_id: Number(project_id),
    sessions: idsOf(sessions),
    conversations: idsOf(conversations),
    actors: idsOf(actors),
    channel: typeof channel === 'string' ? channel : null,
  };
};

const eraseSession = async (args: {
  projectId: number;
  publicId: string;
}): Promise<void> => {
  const session = await db.Session.findOne({ where: args });
  if (session) await removeSession({ session });
};

/**
 * The minted actor, unless an address was given it as its own since or it was
 * joined into another, whose data its id would reach, or its gateway still
 * renews a subscription of it.
 */
const eraseActor = async (args: {
  projectId: number;
  publicId: string;
}): Promise<void> => {
  const actor = await findActorAsNamed({ id: args.publicId });
  if (!actor || actor.projectId !== args.projectId) return;
  if (actor.mergedIntoId !== null) return;
  const actorDbId = actor.id as number;
  const speaking = await db.Address.count({ where: { actorId: actorDbId } });
  if (speaking > 0) return;
  if (await countOwnedActors({ actorDbId })) return;
  const renews = await findRenewalBlocker({
    label: `Actor '${args.publicId}'`,
    subscriber: { actorDbId },
  });
  if (renews) return;
  await removeActor({ actor });
};

export const handleErasure = async (args: {
  item: QueueItem;
}): Promise<void> => {
  const payload = payloadOf(args.item);
  const { actors, channel, conversations, sessions } = payload;
  const projectId = payload.project_id;
  log(
    'handleErasure: sessions=%d actors=%d channel=%s',
    sessions.length,
    actors.length,
    channel
  );
  for (const publicId of sessions) await eraseSession({ projectId, publicId });
  for (const conversationPublicId of conversations) {
    await releaseConversationDirectory({ projectId, conversationPublicId });
  }
  for (const publicId of actors) await eraseActor({ projectId, publicId });
  if (channel === null) return;
  const release = await db.sequelize.transaction((transaction) => {
    return releaseSystemFiles({
      module: 'channels',
      args: { projectId, channelPublicId: channel },
      transaction,
    });
  });
  await release();
};
