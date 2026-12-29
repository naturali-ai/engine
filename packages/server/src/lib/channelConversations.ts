import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { mintActor } from './actorCreation';
import type { ChannelRow } from './channelRecords';
import type { AddressRow, ConversationRow } from './channelTurnRecord';
import type { Transaction } from './dbTransaction';
import { agentReferences } from './resourceReferences';
import { createSession } from './sessionCreate';
import { expireIfInactive } from './sessions';
import { engineSystemTags } from './systemTags';
import { isUniqueViolation } from './uniqueViolation';

const log = createDebug('naturali-engine:channel-flow');

type SessionRow = InstanceType<(typeof db)['Session']>;

/** What `find` answers, or what `create` writes when nothing else did first. */
const findOrCreate = async <T>(args: {
  find: () => Promise<T | null>;
  create: () => Promise<unknown>;
}): Promise<T> => {
  const existing = await args.find();
  if (existing) return existing;
  try {
    await args.create();
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
  const row = await args.find();
  if (row) return row;
  throw new Error('a channel row was deleted as it was created');
};

export const findAddress = (args: {
  projectId: number;
  identifier: string;
}): Promise<AddressRow | null> => {
  return db.Address.findOne({
    where: { projectId: args.projectId, identifier: args.identifier },
  });
};

export const ensureAddress = (args: {
  channel: ChannelRow;
  identifier: string;
  displayName: string | null;
}): Promise<AddressRow> => {
  const { projectId, kind } = args.channel;
  const { displayName, identifier } = args;
  return findOrCreate({
    find: () => {
      return findAddress({ projectId, identifier });
    },
    create: () => {
      return db.Address.create({ projectId, identifier, kind, displayName });
    },
  });
};

/**
 * The actor a row speaks as, minted with the row's link to it the first time,
 * so a crash leaves no actor nothing names.
 */
const ensureActor = async (args: {
  projectId: number;
  name: string;
  lockRow: (transaction: Transaction) => Promise<{
    actorId: number | null;
    link: (actorId: number) => Promise<unknown>;
  }>;
}): Promise<{ id: number; publicId: string }> => {
  return db.sequelize.transaction(async (transaction: Transaction) => {
    const row = await args.lockRow(transaction);
    if (row.actorId !== null) {
      const actor = await db.Actor.findByPk(row.actorId, {
        transaction,
        rejectOnEmpty: true,
      });
      return { id: actor.id as number, publicId: actor.publicId };
    }
    const actor = await mintActor({
      projectId: args.projectId,
      name: args.name,
      transaction,
    });
    await row.link(actor.id as number);
    log('ensureActor: minted actor=%s', actor.publicId);
    return { id: actor.id as number, publicId: actor.publicId };
  });
};

/** The actor of the person an address is. */
export const ensureAddressActor = (address: AddressRow) => {
  return ensureActor({
    projectId: address.projectId,
    name: address.displayName ?? address.publicId,
    lockRow: async (transaction) => {
      const row = await db.Address.findByPk(address.id as number, {
        transaction,
        lock: true,
        rejectOnEmpty: true,
      });
      return {
        actorId: row.actorId,
        link: (actorId) => {
          return row.update({ actorId }, { transaction });
        },
      };
    },
  });
};

/** The actor of a conversation several people share: whom its session is of. */
const ensureConversationActor = (conversation: ConversationRow) => {
  const { address } = conversation;
  return ensureActor({
    projectId: address.projectId,
    name: address.displayName ?? address.publicId,
    lockRow: async (transaction) => {
      const row = await db.ChannelConversation.findByPk(
        conversation.id as number,
        { transaction, lock: true, rejectOnEmpty: true }
      );
      return {
        actorId: row.actorId,
        link: (actorId) => {
          return row.update({ actorId }, { transaction });
        },
      };
    },
  });
};

/** The dialogue of an address, or a thread of it, with one agent. */
export const ensureConversation = (args: {
  channel: ChannelRow;
  address: AddressRow;
  thread: string;
  agentPublicId: string;
}): Promise<ConversationRow> => {
  const where = {
    channelId: args.channel.id as number,
    addressId: args.address.id as number,
    thread: args.thread,
    agentPublicId: args.agentPublicId,
  };
  return findOrCreate({
    find: async () => {
      const row = await db.ChannelConversation.findOne({
        where,
        include: [{ model: db.Address, as: 'address' }],
      });
      return row as ConversationRow | null;
    },
    create: () => {
      return db.ChannelConversation.create(where);
    },
  });
};

/** Whether the channel already answers in a thread of the address. */
export const answersIn = async (args: {
  channel: ChannelRow;
  address: AddressRow | null;
  thread: string | null;
}): Promise<boolean> => {
  if (!args.address || !args.thread) return false;
  const conversations = await db.ChannelConversation.count({
    where: {
      channelId: args.channel.id as number,
      addressId: args.address.id as number,
      thread: args.thread,
    },
  });
  return conversations > 0;
};

const openSessionOf = async (
  conversation: ConversationRow
): Promise<SessionRow | null> => {
  const session = await db.ChannelConversation.findByPk(
    conversation.id as number,
    { include: [{ model: db.Session, as: 'session' }], rejectOnEmpty: true }
  ).then((row) => {
    return row.session;
  });
  if (!session) return null;
  await expireIfInactive(session);
  return session.status === 'open' ? session : null;
};

/**
 * The conversation's open session, holding the channel's window. One that
 * ended is replaced, and the conversation keeps its actor. The session and the
 * conversation's link to it commit together.
 */
export const ensureSession = async (args: {
  channel: ChannelRow;
  conversation: ConversationRow;
  audience: 'one' | 'many';
}): Promise<SessionRow> => {
  const { channel, conversation } = args;
  const open = await openSessionOf(conversation);
  if (open) {
    if (open.maxContextMessages !== channel.maxContextMessages) {
      await open.update({ maxContextMessages: channel.maxContextMessages });
    }
    return open;
  }
  const { agentPublicId } = conversation;
  const agent = await agentReferences.find({
    id: agentPublicId,
    projectId: channel.projectId,
    reach: 'shares',
  });
  if (!agent) {
    throw new DomainError(
      'AGENT_NOT_FOUND',
      `Agent '${agentPublicId}' not found in this project.`
    );
  }
  const actor =
    args.audience === 'one'
      ? await ensureAddressActor(conversation.address)
      : await ensureConversationActor(conversation);
  const session = await createSession({
    projectId: channel.projectId,
    agentId: agent.id as number,
    actorId: actor.publicId,
    credentialGroup: null,
    autoGenerate: false,
    inactivityTtlSeconds: channel.sessionInactivityTtlSeconds ?? undefined,
    maxContextMessages: channel.maxContextMessages,
    systemTags: engineSystemTags({
      channel: channel.publicId,
      address: conversation.address.publicId,
    }),
    onCreated: async ({ sessionDbId, transaction }) => {
      const [linked] = await db.ChannelConversation.update(
        { sessionId: sessionDbId },
        { where: { id: conversation.id as number }, transaction }
      );
      if (linked === 0) {
        throw new Error('the conversation was erased as its session opened');
      }
    },
  });
  log('ensureSession: opened session=%s', session.id);
  return db.Session.findOne({
    where: { publicId: session.id },
    rejectOnEmpty: true,
  });
};
