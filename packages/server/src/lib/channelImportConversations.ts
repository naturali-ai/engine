import { PUBLIC_ID_PREFIXES } from '@naturali/engine-postgresdb';

import { db } from '../db';
import { DomainError } from '../errors';
import {
  addressActionColumns,
  type AddressBody,
  NO_STORED_ACTION,
} from './addresses';
import {
  definitionOfIdentifier,
  surfacesOfIdentifier,
} from './addressIdentifiers';
import { actionOf } from './channelActions';
import type { ChannelDefinition } from './channelDefinition';
import { agentReferences } from './resourceReferences';
import type { Writer } from './writerRule';

/** The addresses and conversations a channel import carries, resolved and checked. */

/** What a `public_id` column holds. */
const PUBLIC_ID_MAX_LENGTH = 32;

export type ImportedAddress = {
  id: string;
  identifier: string;
  displayName: string | null;
  actorId: string | null;
  /** The actor is the project's own; else the address minted it and deletes it. */
  actorBound: boolean;
  action: AddressBody['action'];
  lastMessageAt: Date | null;
  lastMessageKey: string | null;
};

export type ImportedConversation = {
  addressId: string;
  thread: string;
  agentId: string;
  sessionId: string | null;
  /** Its own actor, where several people share it; else the address's speaks. */
  actorId: string | null;
  state: Record<string, unknown>;
};

const invalid = (args: { field: string; message: string }): DomainError => {
  return new DomainError('VALIDATION_FAILED', args.message, {
    field: args.field,
  });
};

/** Refuses an id no row of this type would be given; a chosen one names a URL. */
export const assertGivenId = (args: {
  field: string;
  prefix: string;
  id: string;
}): void => {
  const { field, id, prefix } = args;
  const length = PUBLIC_ID_MAX_LENGTH - prefix.length;
  if (new RegExp(`^${prefix}[\\w-]{1,${length}}$`).test(id)) return;
  throw invalid({
    field,
    message: `'${id}' is not \`${prefix}\` and up to ${length} letters, digits, \`_\` or \`-\`.`,
  });
};

const named = (ids: (string | null)[]): string[] => {
  return [
    ...new Set(
      ids.filter((id): id is string => {
        return id !== null;
      })
    ),
  ];
};

/** The project's actors the import names, by public id. */
const actorsNamed = async (args: {
  projectId: number;
  ids: string[];
}): Promise<Map<string, number>> => {
  const rows = await db.Actor.findAll({
    where: { publicId: args.ids, projectId: args.projectId },
    attributes: ['id', 'publicId'],
  });
  const actors = new Map(
    rows.map((row) => {
      return [row.publicId, row.id as number];
    })
  );
  for (const id of args.ids) {
    if (actors.has(id)) continue;
    throw new DomainError(
      'ACTOR_NOT_FOUND',
      `Actor '${id}' not found in this project.`
    );
  }
  return actors;
};

export type SessionRow = InstanceType<(typeof db)['Session']>;

const sessionsNamed = async (args: {
  projectId: number;
  ids: string[];
}): Promise<Map<string, SessionRow>> => {
  const rows = await db.Session.findAll({
    where: { publicId: args.ids, projectId: args.projectId },
  });
  const sessions = new Map(
    rows.map((row) => {
      return [row.publicId, row];
    })
  );
  for (const id of args.ids) {
    if (sessions.has(id)) continue;
    throw new DomainError(
      'SESSION_NOT_FOUND',
      `Session '${id}' not found in this project.`
    );
  }
  return sessions;
};

const assertAgents = async (args: {
  projectId: number;
  ids: string[];
}): Promise<void> => {
  for (const id of args.ids) {
    const agent = await agentReferences.find({
      id,
      projectId: args.projectId,
      reach: 'shares',
    });
    if (agent) continue;
    throw new DomainError(
      'AGENT_NOT_FOUND',
      `Agent '${id}' not found in this project.`
    );
  }
};

type Actors = Map<string, number>;

const actorDbId = (args: {
  actors: Actors;
  id: string | null;
}): number | null => {
  return args.id === null ? null : (args.actors.get(args.id) ?? null);
};

const prepareAddress = async (args: {
  address: ImportedAddress;
  definition: ChannelDefinition;
  projectId: number;
  actors: Actors;
  writer: Writer;
}) => {
  const { address, projectId, writer } = args;
  const { identifier } = address;
  assertGivenId({
    field: 'addresses',
    prefix: PUBLIC_ID_PREFIXES.address,
    id: address.id,
  });
  const { kind } = definitionOfIdentifier(identifier);
  if (kind !== args.definition.kind) {
    throw invalid({
      field: 'identifier',
      message: `'${identifier}' is not an address of a ${args.definition.kind} channel.`,
    });
  }
  if (address.actorBound && address.actorId === null) {
    throw invalid({
      field: 'actor_bound',
      message: `Address '${address.id}' is bound to no \`actor_id\`.`,
    });
  }
  return {
    publicId: address.id,
    projectId,
    identifier,
    kind,
    displayName: address.displayName,
    actorId: actorDbId({ actors: args.actors, id: address.actorId }),
    actorBound: address.actorBound,
    lastMessageAt: address.lastMessageAt,
    lastMessageKey: address.lastMessageKey,
    ...(await addressActionColumns({
      projectId,
      identifier,
      stored: actionOf(NO_STORED_ACTION),
      body: address.action,
      writer,
    })),
  };
};

export type PreparedAddress = Awaited<ReturnType<typeof prepareAddress>>;

export type PreparedConversation = {
  address: PreparedAddress;
  thread: string;
  agentPublicId: string;
  session: SessionRow | null;
  actorId: number | null;
  state: Record<string, unknown>;
};

/** Whether several people share the conversation; `400` for a thread its place lacks. */
const isShared = (args: {
  definition: ChannelDefinition;
  address: PreparedAddress;
  thread: string;
}): boolean => {
  const { address, definition, thread } = args;
  const surface = surfacesOfIdentifier({
    definition,
    identifier: address.identifier,
  }).find(({ conversation }) => {
    return conversation.by === (thread === '' ? 'place' : 'thread');
  });
  if (surface) return surface.audience === 'many';
  throw invalid({
    field: 'thread',
    message:
      thread === ''
        ? `A conversation at '${address.identifier}' happens in a \`thread\`.`
        : `'${address.identifier}' has no threads.`,
  });
};

const prepareConversation = (args: {
  conversation: ImportedConversation;
  definition: ChannelDefinition;
  addresses: Map<string, PreparedAddress>;
  actors: Actors;
  sessions: Map<string, SessionRow>;
}): PreparedConversation => {
  const { conversation } = args;
  const { addressId, agentId, sessionId, state, thread } = conversation;
  const address = args.addresses.get(addressId);
  if (!address) {
    throw invalid({
      field: 'address_id',
      message: `A conversation names address '${addressId}', which \`addresses\` does not list.`,
    });
  }
  const shared = isShared({ definition: args.definition, address, thread });
  if (shared !== (conversation.actorId !== null)) {
    throw invalid({
      field: 'actor_id',
      message: shared
        ? `Several people share the conversation at '${address.identifier}', so it names its own \`actor_id\`.`
        : `The conversation at '${address.identifier}' speaks as its address's actor and names no \`actor_id\`.`,
    });
  }
  const actorId = actorDbId({ actors: args.actors, id: conversation.actorId });
  const session = sessionId === null ? null : args.sessions.get(sessionId);
  if (session) {
    if (session.agentPublicId !== agentId) {
      throw invalid({
        field: 'agent_id',
        message: `Session '${sessionId}' is with agent '${session.agentPublicId}', not '${agentId}'.`,
      });
    }
    if (session.actorId !== (actorId ?? address.actorId)) {
      throw invalid({
        field: 'session_id',
        message: `Session '${sessionId}' is not of the actor its conversation speaks as.`,
      });
    }
  }
  return {
    address,
    thread,
    agentPublicId: agentId,
    session: session ?? null,
    actorId,
    state,
  };
};

const assertDistinct = (conversations: PreparedConversation[]): void => {
  const seen = new Set<string>();
  for (const { address, agentPublicId, thread } of conversations) {
    const key = JSON.stringify([address.publicId, thread, agentPublicId]);
    if (seen.has(key)) {
      throw invalid({
        field: 'conversations',
        message: `\`conversations\` lists the one at '${address.identifier}' with agent '${agentPublicId}' twice.`,
      });
    }
    seen.add(key);
  }
};

/** Everything the import names, resolved and checked before a row is written. */
export const prepareConversations = async (args: {
  definition: ChannelDefinition;
  projectId: number;
  addresses: ImportedAddress[];
  conversations: ImportedConversation[];
  writer: Writer;
}): Promise<{
  addresses: PreparedAddress[];
  conversations: PreparedConversation[];
}> => {
  const { definition, projectId, writer } = args;
  const actors = await actorsNamed({
    projectId,
    ids: named(
      [...args.addresses, ...args.conversations].map(({ actorId }) => {
        return actorId;
      })
    ),
  });
  const sessions = await sessionsNamed({
    projectId,
    ids: named(
      args.conversations.map(({ sessionId }) => {
        return sessionId;
      })
    ),
  });
  await assertAgents({
    projectId,
    ids: named(
      args.conversations.map(({ agentId }) => {
        return agentId;
      })
    ),
  });
  const addresses = new Map<string, PreparedAddress>();
  for (const address of args.addresses) {
    if (addresses.has(address.id)) {
      throw invalid({
        field: 'addresses',
        message: `\`addresses\` lists '${address.id}' twice.`,
      });
    }
    addresses.set(
      address.id,
      await prepareAddress({ address, definition, projectId, actors, writer })
    );
  }
  const conversations = args.conversations.map((conversation) => {
    return prepareConversation({
      conversation,
      definition,
      addresses,
      actors,
      sessions,
    });
  });
  assertDistinct(conversations);
  return { addresses: [...addresses.values()], conversations };
};
