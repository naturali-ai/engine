import { Op } from '@ttoss/postgresdb';
import { db } from 'src/db';

import { pollUntil } from '../poll';
import { query } from './crashHarness';

/** What a channel or an address held of a person, and its erasure's queue. */

const QUEUE = 'channel_erasures';

/** Makes due the erasures waiting for their next attempt. */
export const hastenErasures = async (): Promise<void> => {
  await query(`UPDATE queue_items SET available_at = 'epoch'
    WHERE queue = '${QUEUE}' AND claimed_at IS NULL`);
};

/**
 * Leaves every erasure as a process killed right after the commit that asked
 * for it does: queued, and run by nobody. Resolves what lets them run.
 */
export const holdErasures = async (): Promise<() => Promise<void>> => {
  await query(`CREATE FUNCTION hold_erasure() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN NEW.available_at = '9999-12-31'; RETURN NEW; END $$`);
  await query(`CREATE TRIGGER hold_erasure BEFORE INSERT ON queue_items
    FOR EACH ROW WHEN (NEW.queue = '${QUEUE}') EXECUTE FUNCTION hold_erasure()`);
  return async () => {
    await query('DROP TRIGGER hold_erasure ON queue_items');
    await query('DROP FUNCTION hold_erasure');
    await hastenErasures();
  };
};

/** The erasures asked for and not done. */
export const pendingErasures = (): Promise<object[]> => {
  return db.QueueItem.findAll({ where: { queue: QUEUE }, raw: true });
};

/** Waits until every erasure is done, each retry without its wait. */
export const erasuresDone = async (): Promise<void> => {
  await pollUntil({
    read: async () => {
      await hastenErasures();
      return pendingErasures();
    },
    done: (left) => {
      return left.length === 0;
    },
  });
};

/** Counts the documents filed under a session's conversation, the session gone or not. */
export const documentsOf = async (
  sessionId: string
): Promise<() => Promise<number>> => {
  const session = await db.Session.findOne({
    where: { publicId: sessionId },
    include: [{ model: db.Conversation, as: 'conversation' }],
    rejectOnEmpty: true,
  });
  const directory = `/.system/conversations/${session.conversation.publicId}/`;
  return () => {
    return db.File.count({ where: { path: { [Op.like]: `${directory}%` } } });
  };
};

/**
 * An open conversation as a message leaves one: a session that carries its
 * channel and address, and the provider's event it stored.
 */
export const openConversation = async (args: {
  post: (path: string, body: Record<string, unknown>) => Promise<string>;
  agentId: string;
  channelId: string;
  addressId: string;
  /** The actor minted for it; none when the address has one of its own. */
  mintedActorId?: string;
  dedupeKey: string;
}): Promise<string> => {
  const { addressId, agentId, channelId, mintedActorId } = args;
  const channel = await db.Channel.findOne({
    where: { publicId: channelId },
    rejectOnEmpty: true,
  });
  const address = await db.Address.findOne({
    where: { publicId: addressId },
    rejectOnEmpty: true,
  });
  const actor =
    mintedActorId === undefined
      ? null
      : await db.Actor.findOne({ where: { publicId: mintedActorId } });
  const sessionId = await args.post('/api/v1/sessions', { agent_id: agentId });
  await args.post(`/api/v1/sessions/${sessionId}/messages`, {
    message: 'what the person wrote',
  });
  await db.Session.update(
    { systemTags: { channel: channelId, address: addressId } },
    { where: { publicId: sessionId } }
  );
  const common = { channelId: channel.id, addressId: address.id };
  await db.ChannelConversation.create({
    ...common,
    agentPublicId: agentId,
    actorId: actor?.id ?? null,
  });
  await db.ChannelInbound.create({
    ...common,
    dedupeKey: args.dedupeKey,
    raw: { text: 'what the person wrote' },
    status: 'completed',
  });
  return sessionId;
};
