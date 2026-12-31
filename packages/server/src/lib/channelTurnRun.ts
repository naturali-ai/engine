import { db } from '../db';
import { readWorkAuthority } from './actorAuthority';
import { currentActorId } from './actorResolution';
import { openNotice, type QueuedNotice } from './agentNotice';
import { type Answer, settleWithAnswer } from './channelAnswers';
import {
  ensureAddress,
  ensureAddressActor,
  ensureSession,
} from './channelConversations';
import type { ChannelTarget } from './channelDefinition';
import { channelAuthority } from './channelGrant';
import { unreadableLine } from './channelLines';
import { readMedia } from './channelMedia';
import { connectedChannel, definitionOf } from './channelRecords';
import {
  consecutiveMessages,
  type ContinuedTurn,
  type ConversationRow,
  type InboundRow,
  placeOf,
  type PlannedTurn,
  senderIdentifierOf,
  surfaceNamed,
} from './channelTurnRecord';
import { waitForIdleSession } from './channelTurnRecovery';
import { addConversationNotice } from './conversationMessages';
import { openToolContext, openValue } from './queuedSecrets';
import { addResolvedSessionUserMessage } from './sessionMessageHelpers';
import { generateSessionResponse } from './sessions';
import { type WorkAuthority } from './workAuthority';

/** What a run leaves: its generation settled, or waiting on a client. */
export type TurnRun = 'settled' | 'paused';

/** Names the generation on what it answers, before the provider is called. */
export const recordGeneration = (ids: number[], started?: ContinuedTurn) => {
  return async (args: { generationId: string }): Promise<void> => {
    await db.ChannelInbound.update(
      {
        generationPublicId: args.generationId,
        ...(started && { turn: started }),
      },
      { where: { id: ids, status: 'pending' } }
    );
  };
};

/** The author's own actor, by the address of their one-to-one conversation. */
const authorActorOf = async (args: {
  row: InboundRow;
  turn: PlannedTurn;
}): Promise<string | null> => {
  const { channel } = args.row;
  const identifier = senderIdentifierOf({
    definition: definitionOf(channel),
    message: args.turn.message,
  });
  if (identifier === null) return null;
  const address = await ensureAddress({
    channel,
    identifier,
    displayName: args.turn.message.author.displayName,
  });
  return (await ensureAddressActor(address)).publicId;
};

/** Where a message is answered without opening a thread. */
export const besideMessage = (turn: PlannedTurn): ChannelTarget => {
  const { place, thread } = turn.message;
  return { place, thread: thread ?? '', beside: true };
};

/** An answer of its own to one message, outside any session. */
export const answerToMessage = (args: {
  row: InboundRow;
  turn: PlannedTurn;
  content: Answer['content'];
  target?: ChannelTarget;
}): Answer => {
  const { content, row, turn } = args;
  const conversation = row.channelConversation;
  return {
    key: `inbound:${row.id}`,
    channelId: row.channelId,
    addressId: row.addressId,
    channelConversationId: row.channelConversationId,
    surface: turn.message.surface,
    target:
      args.target ??
      (conversation
        ? { place: turn.message.place, thread: conversation.thread }
        : besideMessage(turn)),
    answers: {
      messageId: turn.message.messageId,
      authorId: turn.message.author.id,
    },
    content,
  };
};

/**
 * The text the agent reads, media included. `null` once the contact was told
 * the media cannot be read.
 */
export const readText = async (args: {
  row: InboundRow;
  turn: PlannedTurn;
  actorId: string | null;
}): Promise<string | null> => {
  const { row, turn } = args;
  if (turn.message.media.length === 0) return turn.text;
  const media = await readMedia({
    channel: row.channel,
    connected: connectedChannel(row.channel),
    surface: surfaceNamed({
      definition: definitionOf(row.channel),
      name: turn.message.surface,
    }),
    message: turn.message,
    inboundId: row.id as number,
    actorId: args.actorId,
  });
  if (media !== null) {
    return turn.text ? `${media}\n\nCaption: ${turn.text}` : media;
  }
  await settleWithAnswer({
    ids: [row.id as number],
    outcome: { status: 'answered', reason: 'unreadable_media' },
    answer: answerToMessage({
      row,
      turn,
      content: {
        type: 'text',
        text: unreadableLine(turn.language),
        citations: [],
      },
    }),
  });
  return null;
};

type SessionTurn = {
  ids: number[];
  conversation: ConversationRow;
  authorId: string | undefined;
  authority: WorkAuthority | null;
  toolContext: Record<string, string> | null;
  connectionNotice: boolean;
  initiatorGenerationId?: string | null;
  /** What a continuation keeps of itself once its generation is recorded. */
  started?: ContinuedTurn;
  /**
   * What the turn answers, each under the key that stores it once: the
   * contact's words, or a notice the engine wrote, which names no author.
   */
  messages: Array<
    { key: string } & (
      | { from: 'contact'; read: () => Promise<string | null> }
      | { from: 'engine'; read: () => QueuedNotice }
    )
  >;
};

/** Whether a retry finds the message in the session already. */
const isStored = async (args: {
  conversationId: number;
  key: string;
}): Promise<boolean> => {
  const stored = await db.ConversationMessage.count({
    where: { conversationId: args.conversationId, idempotencyKey: args.key },
  });
  return stored > 0;
};

/**
 * Stores the messages and runs one turn over them. What stores the reply writes
 * its delivery and settles `ids` (`channelTurnAnswer.ts`).
 */
const runSessionTurn = async (
  args: SessionTurn & { row: InboundRow }
): Promise<TurnRun> => {
  const { channel } = args.row;
  const { surface } = placeOf({
    definition: definitionOf(channel),
    identifier: args.conversation.address.identifier,
    surface: args.conversation.surface,
  });
  const session = await ensureSession({
    channel,
    conversation: args.conversation,
    audience: surface.audience,
  });
  const conversation = await db.Conversation.findByPk(session.conversationId, {
    rejectOnEmpty: true,
  });
  let answerable = 0;
  for (const entry of args.messages) {
    const { key } = entry;
    if (await isStored({ conversationId: conversation.id as number, key })) {
      answerable += 1;
      continue;
    }
    if (entry.from === 'engine') {
      await addConversationNotice({
        conversationId: conversation.publicId,
        notice: entry.read(),
        idempotencyKey: key,
      });
    } else {
      const message = await entry.read();
      if (message === null) continue;
      await addResolvedSessionUserMessage({
        conversationId: conversation.publicId,
        projectId: conversation.projectId,
        // The engine names the author: a contact holds no permission on an actor.
        actorId: args.authorId ?? null,
        authority: null,
        message,
        idempotencyKey: key,
      });
    }
    await session.update({ lastActivityAt: new Date() });
    answerable += 1;
  }
  if (answerable === 0) return 'settled';

  await waitForIdleSession(session.id as number);
  const result = await generateSessionResponse({
    agentId: session.agentId as number,
    sessionId: session.publicId,
    actorId: args.authorId,
    toolContext: args.toolContext ?? undefined,
    connectionNotice: args.connectionNotice,
    authority: args.authority,
    authUser: undefined,
    initiatorGenerationId: args.initiatorGenerationId,
    channelTurn: true,
    onRecorded: recordGeneration(args.ids, args.started),
  });
  return result.status === 'requires_action' ? 'paused' : 'settled';
};

/** One turn over the messages its author left waiting in the conversation. */
export const runDialogueTurn = async (args: {
  row: InboundRow;
  turn: PlannedTurn;
  conversation: ConversationRow;
}): Promise<TurnRun> => {
  const { conversation, row } = args;
  const batch = await consecutiveMessages({ first: row, turn: args.turn });
  const latest = batch[batch.length - 1].turn;
  const actorId = await authorActorOf({ row, turn: args.turn });
  return runSessionTurn({
    row,
    conversation,
    ids: batch.map((entry) => {
      return entry.row.id as number;
    }),
    authorId: actorId ?? undefined,
    authority: await channelAuthority({
      channel: row.channel,
      agentId: conversation.agentPublicId,
    }),
    toolContext: latest.toolContext,
    connectionNotice: latest.connectionNotice,
    messages: batch.map((entry) => {
      return {
        key: `${row.channel.publicId}:${entry.row.messageKey}`,
        from: 'contact' as const,
        read: () => {
          return readText({ ...entry, actorId });
        },
      };
    }),
  });
};

/** The turn that continues an earlier one, under the authority that one stored. */
export const runContinuation = async (args: {
  row: InboundRow;
  turn: ContinuedTurn;
  conversation: ConversationRow;
}): Promise<TurnRun> => {
  const { row, turn } = args;
  const { sealed } = turn;
  if (!sealed) throw new Error(`channel event ${row.id} began already`);
  return runSessionTurn({
    row,
    conversation: args.conversation,
    ids: [row.id as number],
    authorId: turn.actorId ? await currentActorId(turn.actorId) : undefined,
    authority: await readWorkAuthority(openValue(sealed.authority)),
    toolContext: (await openToolContext(sealed)) ?? null,
    connectionNotice: false,
    initiatorGenerationId: turn.initiatorGenerationId,
    started: turn.holdsCredential ? { ...turn, sealed: null } : turn,
    messages: [
      {
        key: `${row.channel.publicId}:${row.dedupeKey}`,
        from: 'engine',
        read: () => {
          return openNotice(sealed);
        },
      },
    ],
  });
};
