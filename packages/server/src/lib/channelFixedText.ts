import { createHash } from 'node:crypto';

import { db } from '../db';
import type { ActionFields } from './channelActions';
import { type Answer, settleWithAnswer } from './channelAnswers';
import { ensureAddress } from './channelConversations';
import {
  acceptOnce,
  leaveUnanswered,
  messageColumns,
  openThread,
  type Routing,
} from './channelRoutingSteps';
import type { AddressRow } from './channelTurnRecord';
import type { Transaction } from './dbTransaction';

/** Sends a fixed text, and records with it what `also` writes. */
export const answerWithText = async (
  args: Routing & {
    /** Decided in the transaction that settles the message, or before it. */
    text: string | ((transaction: Transaction) => Promise<string>);
    target: Answer['target'];
    address: AddressRow | null;
    also?: (transaction: Transaction) => Promise<void>;
  }
): Promise<void> => {
  const { address, message, row, text } = args;
  await acceptOnce({
    row,
    message,
    addressId: address?.publicId ?? null,
    sessionId: null,
    answer: (announce) => {
      return settleWithAnswer({
        ids: [row.id as number],
        outcome: { status: 'answered' },
        answer: async (transaction) => {
          return {
            key: `inbound:${row.id}`,
            channelId: row.channelId,
            addressId: (address?.id as number | undefined) ?? null,
            channelConversationId: null,
            surface: message.surface,
            target: args.target,
            answers: {
              messageId: message.messageId,
              authorId: message.author.id,
            },
            content: {
              type: 'text',
              text: typeof text === 'string' ? text : await text(transaction),
              citations: [],
            },
          };
        },
        also: async (transaction) => {
          await db.ChannelInbound.update(messageColumns(message), {
            where: { id: row.id as number },
            transaction,
          });
          await args.also?.(transaction);
          await announce(transaction);
        },
      });
    },
  });
};

/** What a repeated text is told apart by: its source and its words. */
const repeatKeyOf = (args: { source: string; text: string }): string => {
  return createHash('sha256')
    .update(`${args.source}:${args.text}`)
    .digest('hex');
};

/** Whether the address read this text within what `repeat` says. */
const wasTold = (args: {
  address: AddressRow;
  repeat: Exclude<ActionFields['repeat'], 'every' | null>;
  key: string;
}): boolean => {
  const { address, repeat } = args;
  if (address.lastMessageKey !== args.key) return false;
  if (repeat === 'once') return true;
  const elapsed = address.lastMessageAt
    ? Date.now() - address.lastMessageAt.getTime()
    : Infinity;
  return elapsed < repeat.after_seconds * 1000;
};

/** The `message` action. Only a repeat policy with a memory creates an address. */
export const routeFixedText = async (
  args: Routing & { action: ActionFields; source: string }
): Promise<void> => {
  const { action, message, row } = args;
  const text = action.text ?? '';
  const repeat = action.repeat ?? 'every';
  if (repeat === 'every') {
    const target = await openThread({ ...args, title: message.text });
    return answerWithText({ ...args, text, target });
  }
  const address = await ensureAddress({
    channel: row.channel,
    identifier: args.identifier,
    displayName:
      args.surface.audience === 'one' ? message.author.displayName : null,
  });
  const key = repeatKeyOf({ source: args.source, text });
  if (wasTold({ address, repeat, key })) {
    return leaveUnanswered({ row, reason: 'repeat' });
  }
  const target = await openThread({ ...args, title: message.text });
  return answerWithText({
    ...args,
    address,
    text,
    target,
    also: async (transaction) => {
      await db.Address.update(
        { lastMessageAt: new Date(), lastMessageKey: key },
        { where: { id: address.id as number }, transaction }
      );
    },
  });
};
