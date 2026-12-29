import { db } from '../db';
import { DomainError } from '../errors';
import type { ActionFields } from './channelActions';
import type { InboundReason } from './channelAnswers';
import { takeApprovalReply } from './channelApprovalReply';
import {
  answersIn,
  ensureAddress,
  ensureConversation,
  ensureSession,
  findAddress,
} from './channelConversations';
import type {
  ChannelDefinition,
  InboundMessage,
  MessageHandling,
  PlaceMoved,
} from './channelDefinition';
import { answerWithText, routeFixedText } from './channelFixedText';
import { takeLinkMessage } from './channelLinking';
import { isAnsweredNo } from './channelPost';
import { connectedChannel, definitionOf } from './channelRecords';
import { resolveChannelAction } from './channelResolver';
import {
  acceptOnce,
  leaveUnanswered,
  messageColumns,
  openThread,
  type Routing,
} from './channelRoutingSteps';
import { failTurn, failureOf } from './channelTurnAnswer';
import {
  findPendingInbound,
  identifierOf,
  type InboundRow,
  type PlannedTurn,
  senderIdentifierOf,
  surfaceNamed,
} from './channelTurnRecord';
import { enqueueTurn } from './channelTurns';
import { takeUnlinkMessage } from './channelUnlinking';
import type { Transaction } from './dbTransaction';
import { isPlainObject } from './plainObject';
import type { QueueItem } from './queue';
import type { StoredError } from './storedError';
import { isUniqueViolation } from './uniqueViolation';

const RETRY_BASE_MS = 1000;

/** An address follows its place to the new name, unless that one is taken. */
const moveAddress = async (args: {
  row: InboundRow;
  definition: ChannelDefinition;
  moved: PlaceMoved;
}): Promise<void> => {
  const { definition, moved, row } = args;
  const surface = surfaceNamed({ definition, name: moved.surface });
  const named = (place: string): string => {
    return identifierOf({ definition, surface, place });
  };
  try {
    await db.Address.update(
      { identifier: named(moved.to) },
      {
        where: {
          projectId: row.channel.projectId,
          identifier: named(moved.from),
        },
      }
    );
  } catch (error) {
    // The new place has an address of its own already.
    if (!isUniqueViolation(error)) throw error;
  }
};

/** Hands a message to its agent's turn, in its conversation's order. */
const queueTurn = async (args: {
  row: InboundRow;
  turn: PlannedTurn;
  addressId: string | null;
  sessionId: string | null;
  columns: { addressId: number | null; channelConversationId: number | null };
}): Promise<void> => {
  const { addressId, columns, row, sessionId, turn } = args;
  const { message } = turn;
  await acceptOnce({
    row,
    message,
    addressId,
    sessionId,
    answer: (announce) => {
      return db.sequelize.transaction(async (transaction: Transaction) => {
        const [routed] = await db.ChannelInbound.update(
          { ...columns, ...messageColumns(message) },
          { where: { id: row.id as number, status: 'pending' }, transaction }
        );
        if (routed === 0) return;
        if (columns.channelConversationId !== null) {
          await db.ChannelConversation.update(
            { surface: message.surface, lastMessageId: message.messageId },
            { where: { id: columns.channelConversationId }, transaction }
          );
        }
        await enqueueTurn({
          inboundId: row.id as number,
          conversationId: columns.channelConversationId,
          transaction,
        });
        await announce(transaction);
      });
    },
  });
};

const planTurn = (args: {
  message: InboundMessage;
  action: ActionFields & { action: PlannedTurn['action'] };
  handling: Extract<MessageHandling, { type: 'answer' }>;
}): PlannedTurn => {
  const { action, handling, message } = args;
  return {
    type: 'message',
    message,
    action: action.action,
    agentId: action.agent_id,
    language: action.language,
    connectionNotice: action.config?.connection_notice === true,
    text: (handling.text ?? message.text).trim(),
    toolContext: handling.toolContext ?? null,
    oneshot: handling.oneshot ?? { mode: 'thread' },
  };
};

const routeToAgent = async (
  args: Routing & { turn: PlannedTurn; agentId: string }
): Promise<void> => {
  const { message, row, turn } = args;
  const { channel } = row;
  if (turn.action === 'oneshot') {
    const addressDbId = (args.address?.id as number | undefined) ?? null;
    return queueTurn({
      row,
      turn,
      addressId: args.address?.publicId ?? null,
      sessionId: null,
      columns: { addressId: addressDbId, channelConversationId: null },
    });
  }
  const target = await openThread({ ...args, title: turn.text });
  const address = await ensureAddress({
    channel,
    identifier: args.identifier,
    displayName:
      args.surface.audience === 'one' ? message.author.displayName : null,
  });
  const conversation = await ensureConversation({
    channel,
    address,
    thread: target.thread,
    agentPublicId: args.agentId,
  });
  const session = await ensureSession({
    channel,
    conversation,
    audience: args.surface.audience,
  });
  return queueTurn({
    row,
    turn,
    addressId: address.publicId,
    sessionId: session.publicId,
    columns: {
      addressId: address.id as number,
      channelConversationId: conversation.id as number,
    },
  });
};

/** The kind's reading of its own config keys against the message. */
const handlingOf = (args: {
  definition: ChannelDefinition;
  action: ActionFields;
  message: InboundMessage;
  ownsThread: boolean;
}): MessageHandling => {
  const { action, definition } = args;
  if (!definition.handle || action.action === 'silence') {
    return { type: 'answer' };
  }
  const config = action.config?.[definition.kind];
  return definition.handle({
    action: action.action,
    config: isPlainObject(config) ? config : {},
    message: args.message,
    ownsThread: args.ownsThread,
  });
};

type Answering = {
  action: ActionFields & { action: PlannedTurn['action'] };
  /** What decided it, told apart by the repeat policy. */
  source: string;
  handling: Exclude<MessageHandling, { type: 'ignore' }>;
};

/** What answers a message, or why nothing does. It creates nothing. */
const decide = async (routing: Routing): Promise<Answering | InboundReason> => {
  const { address, definition, message, row } = routing;
  const resolved = await resolveChannelAction({
    definition,
    channel: row.channel,
    surface: message.surface,
    address,
    attributes: message.attributes,
    senderIdentifier: senderIdentifierOf({ definition, message }),
  });
  const { action } = resolved;
  if (action.action === null || action.action === 'silence') return 'silence';
  const ownsThread = await answersIn({
    channel: row.channel,
    address,
    thread: message.thread,
  });
  // A dialogue goes on in its thread without naming the bot again.
  const follows = ownsThread && action.action === 'agent';
  if (!message.addressedToBot && !follows) return 'not_addressed';
  const handling = handlingOf({ definition, action, message, ownsThread });
  if (handling.type === 'ignore') return 'ignored';
  return {
    action: { ...action, action: action.action },
    source: resolved.routeId ?? resolved.source,
    handling,
  };
};

/**
 * Takes what no agent reads; `null` once one of them took the message. The
 * approval is first, so the word that unlinks and a link code end its question.
 */
const takeAnswers = async (received: Routing): Promise<Routing | null> => {
  let routing: Routing | null = received;
  for (const take of [takeApprovalReply, takeUnlinkMessage, takeLinkMessage]) {
    routing = routing && (await take(routing));
  }
  return routing;
};

/**
 * Gives a message to what answers it. A thread is opened, and an address kept,
 * only for one that something answers.
 */
const routeMessage = async (received: Routing): Promise<void> => {
  const routing = await takeAnswers(received);
  if (!routing) return;
  const { message, row } = routing;
  const decided = await decide(routing);
  if (typeof decided === 'string') {
    return leaveUnanswered({ row, reason: decided });
  }
  const { action, handling, source } = decided;
  if (handling.type === 'reply') {
    return answerWithText({
      ...routing,
      text: handling.text,
      target: {
        place: message.place,
        thread: message.thread ?? '',
        beside: true,
      },
    });
  }
  const turn = planTurn({ message, action, handling });
  const { agentId } = turn;
  const says = turn.text !== '' || message.media.length > 0;
  if (agentId !== null && !says) {
    return leaveUnanswered({ row, reason: 'empty_message' });
  }
  // Kept before anything can fail, so a failure knows whom to tell.
  await row.update({ turn });
  return agentId === null
    ? routeFixedText({ ...routing, action, source })
    : routeToAgent({ ...routing, turn, agentId });
};

/**
 * A refusal no retry changes, such as a deleted agent or a thread the provider
 * will not open, ends the message now.
 */
const failRefused = async (args: {
  id: number;
  error: unknown;
}): Promise<void> => {
  const { error } = args;
  if (!(error instanceof DomainError)) throw error;
  if (error.httpStatus >= 500 && !isAnsweredNo(error)) throw error;
  const row = await findPendingInbound({ id: args.id });
  if (row) await failTurn({ row, failure: failureOf(error) });
};

/** Reads one stored event and gives it to what answers it. */
export const handleInbound = async (args: {
  item: QueueItem;
}): Promise<void> => {
  const id = Number(args.item.payload.inbound_id);
  const row = await findPendingInbound({ id });
  // Settled or handed to its turn before a crash, or erased.
  if (!row || row.messageKey !== null || row.raw === null) return;
  const definition = definitionOf(row.channel);
  const connected = connectedChannel(row.channel);
  const parsed = await definition.parse({ channel: connected, raw: row.raw });
  if (!parsed) return leaveUnanswered({ row, reason: 'no_message' });
  if (parsed.type === 'place_moved') {
    await moveAddress({ row, definition, moved: parsed });
    return leaveUnanswered({ row, reason: 'place_moved' });
  }
  const surface = surfaceNamed({ definition, name: parsed.surface });
  const identifier = identifierOf({ definition, surface, place: parsed.place });
  const address = await findAddress({
    projectId: row.channel.projectId,
    identifier,
  });
  await routeMessage({
    row,
    definition,
    connected,
    surface,
    message: parsed,
    address,
    identifier,
  }).catch((error: unknown) => {
    return failRefused({ id, error });
  });
};

/** The attempts are over with the event unrouted: it is failed and announced. */
export const handleInboundFailed = async (args: {
  item: QueueItem;
  error: StoredError;
}): Promise<void> => {
  const id = Number(args.item.payload.inbound_id);
  const row = await findPendingInbound({ id });
  if (!row || row.messageKey !== null) return;
  await failTurn({ row, failure: { error: args.error, limited: false } });
};

export const inboundRetryDelayMs = (args: { failures: number }): number => {
  return RETRY_BASE_MS * 4 ** (args.failures - 1);
};
