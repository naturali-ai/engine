import createDebug from 'debug';

import { db } from '../db';
import type {
  AnsweredMessage,
  ChannelTarget,
  InboundMessage,
} from './channelDefinition';
import { deliveryQueue } from './channelQueueNames';
import type { Citation } from './citationVerification';
import type { Transaction } from './dbTransaction';
import { enqueue, kickQueue } from './queue';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:channel-flow');

/** Why a message ended with no answer from an agent or a fixed text. */
export type InboundReason =
  | 'silence'
  | 'not_addressed'
  | 'ignored'
  | 'repeat'
  | 'duplicate'
  | 'no_message'
  | 'place_moved'
  | 'empty_message'
  | 'empty_answer'
  | 'no_reply'
  /** A yes that approved what the chat was asked: the turn it resumes answers. */
  | 'approval'
  | 'unreadable_media'
  /** A link code sent where others read it, in a message to nobody. */
  | 'link_code_exposed';

/** The one outcome an accepted event ends in. */
export type InboundOutcome =
  | { status: 'answered'; reason?: InboundReason }
  | { status: 'unanswered'; reason: InboundReason }
  | { status: 'failed'; error: StoredError };

export type DeliveryContent =
  | { type: 'text'; text: string; citations: Citation[] }
  | { type: 'reaction'; emoji: string; message: InboundMessage };

/** Something to send, and where. */
export type Answer = {
  /** What it answers, so one answer is written once. */
  key: string;
  channelId: number;
  addressId: number | null;
  channelConversationId: number | null;
  surface: string;
  target: ChannelTarget;
  answers: AnsweredMessage | null;
  content: DeliveryContent;
};

/** A delivery's `payload`: the answer, then the requests it became. */
export type DeliveryPayload =
  | {
      type: 'answer';
      target: ChannelTarget;
      answers: AnsweredMessage | null;
      content: DeliveryContent;
    }
  | { type: 'requests'; requests: object[]; sent: number };

/**
 * Writes an answer and what delivers it, inside the transaction that settles
 * what it answers: neither is ever committed without the other. An answer
 * already written is left as it is.
 */
export const writeAnswer = async (args: {
  answer: Answer;
  transaction: Transaction;
}): Promise<void> => {
  const { answer, transaction } = args;
  const { answers, content, target } = answer;
  const payload: DeliveryPayload = { type: 'answer', target, answers, content };
  const [row] = await db.ChannelDelivery.bulkCreate(
    [
      {
        channelId: answer.channelId,
        addressId: answer.addressId,
        channelConversationId: answer.channelConversationId,
        messageKey: answer.key,
        surface: answer.surface,
        answersMessageId: answers?.messageId ?? null,
        payload,
      },
    ],
    { ignoreDuplicates: true, transaction }
  );
  const id = row.id as number | null;
  log('writeAnswer: key=%s delivery=%s', answer.key, id);
  if (id === null) return;
  await enqueue({
    queue: deliveryQueue,
    payload: { delivery_id: id },
    thread: `${answer.channelId}:${target.place}:${target.thread}`,
    transaction,
  });
  transaction.afterCommit(() => {
    kickQueue({ queue: deliveryQueue });
  });
};

/**
 * Settles events that nothing settled yet, dropping their content; the number
 * it settled.
 */
export const settleInbound = async (args: {
  ids: number[];
  outcome: InboundOutcome;
  transaction?: Transaction;
}): Promise<number> => {
  const { outcome } = args;
  const [settled] = await db.ChannelInbound.update(
    {
      status: outcome.status,
      reason: 'reason' in outcome ? (outcome.reason ?? null) : null,
      error: outcome.status === 'failed' ? outcome.error : null,
      raw: null,
      turn: null,
    },
    {
      where: { id: args.ids, status: 'pending' },
      transaction: args.transaction,
    }
  );
  log(
    'settleInbound: ids=%o status=%s settled=%d',
    args.ids,
    outcome.status,
    settled
  );
  return settled;
};

/** Settles events with the answer they end in, or neither; whether it did. */
export const settleWithAnswer = async (args: {
  ids: number[];
  outcome: InboundOutcome;
  answer: Answer | null | ((transaction: Transaction) => Promise<Answer>);
  /** Another write that commits with them. */
  also?: (transaction: Transaction) => Promise<void>;
}): Promise<boolean> => {
  return db.sequelize.transaction(async (transaction: Transaction) => {
    const settled = await settleInbound({
      ids: args.ids,
      outcome: args.outcome,
      transaction,
    });
    if (settled === 0) return false;
    const answer =
      typeof args.answer === 'function'
        ? await args.answer(transaction)
        : args.answer;
    if (answer) await writeAnswer({ answer, transaction });
    await args.also?.(transaction);
    return true;
  });
};
