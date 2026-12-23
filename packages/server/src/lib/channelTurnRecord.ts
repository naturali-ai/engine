import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import type {
  ChannelDefinition,
  ChannelSurface,
  InboundMessage,
  OneshotReply,
} from './channelDefinition';
import { channelIncludes, type ChannelRow } from './channelRecords';

/** What `channel_inbound` holds of a message or a continuation until it is settled. */

export type AddressRow = InstanceType<(typeof db)['Address']>;
export type ConversationRow = InstanceType<
  (typeof db)['ChannelConversation']
> & { address: AddressRow };

/** A message routing gave to an agent: what runs, fixed when it was routed. */
export type PlannedTurn = {
  type: 'message';
  message: InboundMessage;
  action: 'agent' | 'oneshot' | 'message';
  /** `null` for a `message`, which runs none. */
  agentId: string | null;
  language: string | null;
  connectionNotice: boolean;
  /** What the agent reads, before the message's media. */
  text: string;
  toolContext: Record<string, string> | null;
  oneshot: OneshotReply;
};

/** The later turn of one a message began, after an approval or a hand-off. */
export type ContinuedTurn = {
  type: 'continuation';
  language: string | null;
  initiatorGenerationId: string | null;
  /** The author the continued turn answered. */
  actorId: string | null;
  /** Whether what it runs with holds a person's credential. */
  holdsCredential: boolean;
  /** `null` once a turn that holds a credential started. */
  sealed: SealedWork | null;
};

/** What a continuation runs with, each encrypted (`queuedSecrets.ts`). */
export type SealedWork = {
  /** It may quote a tool's output, which an agent may retain nowhere. */
  message: string;
  authority: string;
  tool_context?: string;
};

type ChannelTurn = PlannedTurn | ContinuedTurn;

const isChannelTurn = (value: object): value is ChannelTurn => {
  return 'type' in value && typeof value.type === 'string';
};

export type InboundRow = InstanceType<(typeof db)['ChannelInbound']> & {
  channel: ChannelRow;
  address: AddressRow | null;
  channelConversation: ConversationRow | null;
};

export const turnOf = (row: Pick<InboundRow, 'turn'>): ChannelTurn | null => {
  return row.turn !== null && isChannelTurn(row.turn) ? row.turn : null;
};

const inboundIncludes = () => {
  return [
    { model: db.Channel, as: 'channel', include: channelIncludes() },
    { model: db.Address, as: 'address' },
    {
      model: db.ChannelConversation,
      as: 'channelConversation',
      include: [{ model: db.Address, as: 'address' }],
    },
  ];
};

/** The row while nothing settled it; `null` once settled, or erased. */
export const findPendingInbound = async (args: {
  id: number;
}): Promise<InboundRow | null> => {
  const row = await db.ChannelInbound.findOne({
    where: { id: args.id, status: 'pending' },
    include: inboundIncludes(),
  });
  return row as InboundRow | null;
};

/**
 * The messages of one author waiting one after the other in the conversation,
 * from `first` on: they get one turn.
 */
export const consecutiveMessages = async (args: {
  first: InboundRow;
  turn: PlannedTurn;
}): Promise<Array<{ row: InboundRow; turn: PlannedTurn }>> => {
  const { first } = args;
  const later = (await db.ChannelInbound.findAll({
    where: {
      channelConversationId: first.channelConversationId,
      status: 'pending',
      id: { [Op.gt]: first.id },
    },
    include: inboundIncludes(),
    order: [['id', 'ASC']],
  })) as InboundRow[];
  const batch = [{ row: first, turn: args.turn }];
  for (const row of later) {
    const turn = turnOf(row);
    if (turn?.type !== 'message') break;
    if (turn.message.author.id !== args.turn.message.author.id) break;
    batch.push({ row, turn });
  }
  return batch;
};

export const surfaceNamed = (args: {
  definition: ChannelDefinition;
  name: string;
}): ChannelSurface => {
  const surface = args.definition.surfaces.find(({ name }) => {
    return name === args.name;
  });
  if (surface) return surface;
  throw new Error(
    `channel kind '${args.definition.kind}' has no surface '${args.name}'`
  );
};

/** How a place of a surface is named, `<kind>:<prefix>:<place>`. */
export const identifierOf = (args: {
  definition: ChannelDefinition;
  surface: ChannelSurface;
  place: string;
}): string => {
  return `${args.definition.kind}:${args.surface.place.prefix}:${args.place}`;
};

/** The place an identifier names, on the surface its latest message arrived on. */
export const placeOf = (args: {
  definition: ChannelDefinition;
  identifier: string;
  /** Written with each message, so set wherever a turn runs. */
  surface: string | null;
}): { surface: ChannelSurface; place: string } => {
  const { definition } = args;
  const surface = surfaceNamed({ definition, name: args.surface ?? '' });
  const prefix = identifierOf({ definition, surface, place: '' });
  return { surface, place: args.identifier.slice(prefix.length) };
};

/**
 * Who wrote a message, as the identifier of their own one-to-one conversation;
 * `null` where the kind has none.
 */
export const senderIdentifierOf = (args: {
  definition: ChannelDefinition;
  message: InboundMessage;
}): string | null => {
  const { definition, message } = args;
  const surface = surfaceNamed({ definition, name: message.surface });
  if (surface.audience === 'one') {
    return identifierOf({ definition, surface, place: message.place });
  }
  const own = definition.surfaces.find(({ audience }) => {
    return audience === 'one';
  });
  if (!own) return null;
  return identifierOf({ definition, surface: own, place: message.author.id });
};
