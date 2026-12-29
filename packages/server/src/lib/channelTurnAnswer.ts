import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import {
  type Answer,
  type InboundOutcome,
  settleInbound,
  settleWithAnswer,
  writeAnswer,
} from './channelAnswers';
import type { AnsweredMessage } from './channelDefinition';
import { errorLine, neutralLine } from './channelLines';
import { type ChannelRow, definitionOf } from './channelRecords';
import { emitTurnRefused } from './channelTurnEvents';
import {
  type ConversationRow,
  type InboundRow,
  placeOf,
  turnOf,
} from './channelTurnRecord';
import { answerToMessage } from './channelTurnRun';
import type { Transaction } from './dbTransaction';
import type { StoringTurn } from './generatedTurnHook';
import { SPEND_REFUSAL_CODES } from './stepRefusal';
import {
  INTERNAL_FAILURE,
  type StoredError,
  toStoredError,
} from './storedError';

const log = createDebug('naturali-engine:channel-flow');

/**
 * An answer in a conversation, replying to the message its turn answered: the
 * conversation's latest may have arrived while the turn ran.
 */
export const answerToConversation = (args: {
  key: string;
  channel: ChannelRow;
  conversation: ConversationRow;
  answers: AnsweredMessage | null;
  content: Answer['content'];
}): Answer => {
  const { channel, conversation } = args;
  const { surface, place } = placeOf({
    definition: definitionOf(channel),
    identifier: conversation.address.identifier,
    surface: conversation.surface,
  });
  return {
    key: args.key,
    channelId: conversation.channelId,
    addressId: conversation.addressId,
    channelConversationId: conversation.id as number,
    surface: surface.name,
    target: { place, thread: conversation.thread },
    answers: args.answers,
    content: args.content,
  };
};

/** More turns than one message's approvals and hand-offs chain. */
const CHAIN_LIMIT = 20;

/**
 * The generation and those it continues, one after another, in the same
 * session: an approval's turn may ask for an approval of its own.
 */
const continuedChain = async (args: {
  generationId: string;
  transaction?: Transaction;
}): Promise<{ ids: string[]; sessionId: number | null }> => {
  const { generationId, transaction } = args;
  let current = await db.Generation.findOne({
    where: { publicId: generationId },
    attributes: ['publicId', 'sessionId', 'initiatorGenerationId'],
    transaction,
  });
  const sessionId = current?.sessionId ?? null;
  const ids = [generationId];
  while (current?.initiatorGenerationId && ids.length < CHAIN_LIMIT) {
    current = await db.Generation.findOne({
      where: { id: current.initiatorGenerationId },
      attributes: ['publicId', 'sessionId', 'initiatorGenerationId'],
      transaction,
    });
    if (current?.sessionId !== sessionId) break;
    ids.push(current.publicId);
  }
  return { ids, sessionId };
};

/** The latest provider message of `rows`, newest first, with its author. */
const answeredMessageOf = (rows: InboundRow[]): AnsweredMessage | null => {
  const row = rows.find(({ messageId }) => {
    return messageId !== null;
  });
  if (!row?.messageId) return null;
  const turn = turnOf(row);
  return {
    messageId: row.messageId,
    authorId: turn?.type === 'message' ? turn.message.author.id : null,
  };
};

/** The message the turn a continuation continues answered. */
const continuedMessageOf = async (args: {
  row: InboundRow;
  initiatorGenerationId: string | null;
}): Promise<AnsweredMessage | null> => {
  const { initiatorGenerationId, row } = args;
  if (!initiatorGenerationId) return null;
  const { ids } = await continuedChain({ generationId: initiatorGenerationId });
  const rows = (await db.ChannelInbound.findAll({
    where: {
      generationPublicId: ids,
      channelConversationId: row.channelConversationId,
    },
    order: [['id', 'DESC']],
  })) as InboundRow[];
  return answeredMessageOf(rows);
};

/**
 * The messages a generation answers: those that name it, and those that name
 * one it continues in the same session, as a client's released call does.
 */
const answeredBy = async (args: StoringTurn): Promise<InboundRow[]> => {
  const { generationId, transaction } = args;
  const { ids, sessionId } = await continuedChain(args);
  const rows = (await db.ChannelInbound.findAll({
    where: {
      generationPublicId: ids,
      channelConversationId: { [Op.ne]: null },
    },
    include: [
      { model: db.Channel, as: 'channel' },
      {
        model: db.ChannelConversation,
        as: 'channelConversation',
        include: [{ model: db.Address, as: 'address' }],
      },
    ],
    order: [['id', 'DESC']],
    transaction,
  })) as InboundRow[];
  return rows.filter((row) => {
    return (
      row.generationPublicId === generationId ||
      row.channelConversation?.sessionId === sessionId
    );
  });
};

/**
 * Writes the delivery of a turn an inbound message began, with the reply it
 * delivers. The message names its generation before the provider is called, so
 * a turn nothing names, such as one an API caller started on the session, is
 * not sent to the contact.
 */
export const deliverStoredTurn = async (turn: StoringTurn): Promise<void> => {
  const { generationId, transaction } = turn;
  const rows = await answeredBy(turn);
  if (rows.length === 0) return;
  const [latest] = rows;
  const { channel, channelConversation: conversation } = latest;
  if (!conversation) return;
  const answers = answeredMessageOf(rows);
  const text = turn.content.trim();
  const outcome: InboundOutcome = text
    ? { status: 'answered' }
    : { status: 'unanswered', reason: 'empty_answer' };
  log('deliverStoredTurn: generation=%s %s', generationId, outcome.status);
  await settleInbound({
    ids: rows.map((row) => {
      return row.id as number;
    }),
    outcome,
    transaction,
  });
  if (!text) return;
  await writeAnswer({
    answer: answerToConversation({
      key: `generation:${generationId}`,
      channel,
      conversation,
      answers,
      content: { type: 'text', text, citations: turn.citations },
    }),
    transaction,
  });
};

/**
 * Refusals that are a limit of the owner's or their pause, which the contact
 * reads as the neutral line; so does any refusal another party decided, and
 * every spend refusal.
 */
const LIMIT_CODES: ReadonlySet<string> = new Set([
  'PROJECT_PAUSED',
  'QUOTA_EXCEEDED',
  'QUOTA_STORAGE_EXCEEDED',
  ...SPEND_REFUSAL_CODES,
  'SHARE_CAP_EXCEEDED',
  'MODEL_NOT_PRICED',
]);

/** What ended a turn: the error it records, and whether a limit refused it. */
export type TurnFailure = { error: StoredError; limited: boolean };

export const failureOf = (error: unknown): TurnFailure => {
  return {
    error: toStoredError({
      error,
      opaque: INTERNAL_FAILURE,
      label: 'channel turn',
    }),
    limited:
      error instanceof DomainError &&
      (error.relayed || LIMIT_CODES.has(error.code)),
  };
};

/** The message a turn answers; a continuation's is the turn it continues. */
const answeredMessageOfTurn = async (
  row: InboundRow
): Promise<AnsweredMessage | null> => {
  const turn = turnOf(row);
  if (turn?.type === 'message') {
    return {
      messageId: turn.message.messageId,
      authorId: turn.message.author.id,
    };
  }
  if (turn?.type !== 'continuation') return null;
  return continuedMessageOf({
    row,
    initiatorGenerationId: turn.initiatorGenerationId,
  });
};

const failureLine = (args: {
  row: InboundRow;
  failure: TurnFailure;
  answers: AnsweredMessage | null;
}): Answer | null => {
  const { failure, row } = args;
  const turn = turnOf(row);
  if (!turn) return null;
  // The owner asked for no reply of any kind.
  if (
    turn.type === 'message' &&
    turn.action === 'oneshot' &&
    turn.oneshot.mode === 'none'
  ) {
    return null;
  }
  const content: Answer['content'] = {
    type: 'text',
    text: failure.limited
      ? neutralLine(turn.language)
      : errorLine({ channel: row.channel, language: turn.language }),
    citations: [],
  };
  if (turn.type === 'message') return answerToMessage({ row, turn, content });
  if (!row.channelConversation) return null;
  return answerToConversation({
    key: `inbound:${row.id}`,
    channel: row.channel,
    conversation: row.channelConversation,
    answers: args.answers,
    content,
  });
};

/**
 * Ends what `row` asked, and every message its turn took with it, as failed:
 * the contact reads the channel's error line, and a turn that never ran is
 * announced with what refused it.
 */
export const failTurn = async (args: {
  row: InboundRow;
  failure: TurnFailure;
}): Promise<void> => {
  const { failure, row } = args;
  const together = row.generationPublicId
    ? await db.ChannelInbound.findAll({
        where: {
          channelId: row.channelId,
          generationPublicId: row.generationPublicId,
          status: 'pending',
        },
        attributes: ['id'],
      })
    : [];
  const ids = new Set([
    row.id as number,
    ...together.map(({ id }) => {
      return id as number;
    }),
  ]);
  log('failTurn: inbound=%o code=%s', [...ids], failure.error.code);
  const answers = await answeredMessageOfTurn(row);
  await settleWithAnswer({
    ids: [...ids],
    outcome: { status: 'failed', error: failure.error },
    answer: failureLine({ ...args, answers }),
    also: async (transaction) => {
      if (row.generationPublicId) return;
      await emitTurnRefused({
        row,
        messageId: answers?.messageId ?? null,
        error: failure.error,
        transaction,
      });
    },
  });
};
