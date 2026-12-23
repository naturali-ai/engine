import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import { DomainError } from '../errors';
import type {
  PreparedAddress,
  PreparedConversation,
  SessionRow,
} from './channelImportConversations';
import type { Transaction } from './dbTransaction';
import { engineSystemTags } from './systemTags';

/** What a channel import stores of its addresses and conversations. */

const conflict = (args: {
  message: string;
  meta: Record<string, string>;
}): DomainError => {
  return new DomainError('CHANNEL_IMPORT_CONFLICT', args.message, args.meta);
};

/** The address under its given id; its database id. */
const writeAddress = async (args: {
  address: PreparedAddress;
  transaction: Transaction;
}): Promise<number> => {
  const { address, transaction } = args;
  const { identifier, projectId, publicId } = address;
  const stored = await db.Address.findAll({
    where: { [Op.or]: [{ publicId }, { projectId, identifier }] },
    transaction,
    lock: true,
  });
  for (const row of stored) {
    if (
      row.publicId !== publicId ||
      row.projectId !== projectId ||
      row.identifier !== identifier
    ) {
      throw conflict({
        message: `Address '${publicId}' or its identifier '${identifier}' is held by another address.`,
        meta: { address_id: publicId },
      });
    }
    // What one person said is never carried on as another.
    const spoken =
      row.actorId === address.actorId
        ? 0
        : await db.ChannelConversation.count({
            where: { addressId: row.id },
            transaction,
          });
    if (spoken > 0) {
      throw conflict({
        message: `Address '${publicId}' speaks as another actor on another channel.`,
        meta: { address_id: publicId },
      });
    }
  }
  const row = stored[0]
    ? await stored[0].update(address, { transaction })
    : await db.Address.create(address, { transaction });
  return row.id as number;
};

type ImportedChannel = { dbId: number; publicId: string; projectId: number };

const writeConversation = async (args: {
  channel: ImportedChannel;
  addressDbId: number;
  conversation: PreparedConversation;
  transaction: Transaction;
}): Promise<void> => {
  const { channel, conversation, transaction } = args;
  const { actorId, address, agentPublicId, session, state, thread } =
    conversation;
  await db.ChannelConversation.create(
    {
      channelId: channel.dbId,
      addressId: args.addressDbId,
      thread,
      agentPublicId,
      sessionId: session?.id ?? null,
      actorId,
      state,
    },
    { transaction }
  );
  if (!session) return;
  // Erasing the channel or the address finds its sessions by these.
  await session.update(
    {
      systemTags: {
        ...session.systemTags,
        ...engineSystemTags({
          channel: channel.publicId,
          address: address.publicId,
        }),
      },
    },
    { transaction, silent: true }
  );
};

/** Refuses two conversations carried on in one session. */
const assertSessionsApart = async (args: {
  sessions: SessionRow[];
  transaction: Transaction;
}): Promise<void> => {
  for (const session of args.sessions) {
    const held = await db.ChannelConversation.count({
      where: { sessionId: session.id },
      transaction: args.transaction,
    });
    if (held < 2) continue;
    throw conflict({
      message: `Session '${session.publicId}' belongs to more than one conversation.`,
      meta: { session_id: session.publicId },
    });
  }
};

/**
 * Refuses an actor minted for one address or conversation that another holds:
 * erasing the one deletes the actor and what the other said.
 */
const assertMintedActorsApart = async (args: {
  actorIds: number[];
  transaction: Transaction;
}): Promise<void> => {
  const { transaction } = args;
  for (const actorId of new Set(args.actorIds)) {
    const where = { actorId };
    const addresses = await db.Address.findAll({
      where,
      attributes: ['actorBound'],
      transaction,
    });
    const conversations = await db.ChannelConversation.count({
      where,
      transaction,
    });
    const minted =
      conversations > 0 ||
      addresses.some(({ actorBound }) => {
        return !actorBound;
      });
    if (!minted || addresses.length + conversations < 2) continue;
    const actor = await db.Actor.findByPk(actorId, {
      attributes: ['publicId'],
      rejectOnEmpty: true,
      transaction,
    });
    throw conflict({
      message: `Actor '${actor.publicId}' was created for one address or conversation and is held by another too.`,
      meta: { actor_id: actor.publicId },
    });
  }
};

/** The channel's conversations as imported, in place of the ones stored. */
export const writeConversations = async (args: {
  channel: ImportedChannel;
  addresses: PreparedAddress[];
  conversations: PreparedConversation[];
  transaction: Transaction;
}): Promise<void> => {
  const { channel, conversations, transaction } = args;
  await db.ChannelConversation.destroy({
    where: { channelId: channel.dbId },
    transaction,
  });
  const addressDbIds = new Map<string, number>();
  for (const address of args.addresses) {
    addressDbIds.set(
      address.publicId,
      await writeAddress({ address, transaction })
    );
  }
  for (const conversation of conversations) {
    const addressDbId = addressDbIds.get(conversation.address.publicId);
    if (addressDbId === undefined) continue;
    await writeConversation({
      channel,
      addressDbId,
      conversation,
      transaction,
    });
  }
  await assertSessionsApart({
    sessions: conversations.flatMap(({ session }) => {
      return session ? [session] : [];
    }),
    transaction,
  });
  await assertMintedActorsApart({
    actorIds: [...args.addresses, ...conversations].flatMap(({ actorId }) => {
      return actorId === null ? [] : [actorId];
    }),
    transaction,
  });
};
