import createDebug from 'debug';

import { db } from '../db';
import { ensureAddress } from './channelConversations';
import { detachAddress } from './channelErasure';
import { answerWithText } from './channelFixedText';
import { accountLabelOf } from './channelLinkAccount';
import { isYes, linkCodeIn } from './channelLinkCode';
import { accountLine, linkLine } from './channelLinkLines';
import { queueLinkNotice } from './channelLinkNotice';
import {
  burnLinkCode,
  type ChannelLinkRow,
  claimLinkCode,
  closeQuestions,
  guessedTooOften,
  languageOfLink,
  openQuestionOf,
} from './channelLinks';
import { resolveChannelAction } from './channelResolver';
import {
  isReportedBefore,
  leaveUnanswered,
  type Routing,
} from './channelRoutingSteps';
import { type AddressRow, senderIdentifierOf } from './channelTurnRecord';
import type { Transaction } from './dbTransaction';

/**
 * Linking an address to a signed-in actor, for every kind. The person sends a
 * code of the actor's from the address, the chat names the account, and only a
 * yes from the same address binds it. No message here reaches an agent.
 */

const log = createDebug('naturali-engine:channel-links');

export type Linking = Routing & { language: string | null };

/**
 * How far a provider's time may read before the one here for the same moment:
 * under a second, for one told in whole seconds, and two between the clocks.
 */
const CLOCK_SLACK_MS = 3000;

const placeOfLink = ({ row, identifier }: Routing) => {
  return { channelDbId: row.channelId, identifier };
};

/**
 * The message with the language its answer is in: its link's, or without one
 * that of what would have answered the message.
 */
export const withLanguage = async (
  args: Routing & { link: ChannelLinkRow | null }
): Promise<Linking> => {
  const { link, ...routing } = args;
  const { address, definition, message, row } = routing;
  const { action } = await resolveChannelAction({
    definition,
    channel: row.channel,
    surface: message.surface,
    address,
    attributes: message.attributes,
    senderIdentifier: senderIdentifierOf({ definition, message }),
  });
  const channelLanguage = action.language;
  return { ...routing, language: languageOfLink({ link, channelLanguage }) };
};

export const say = (
  args: Linking & {
    text: string | ((transaction: Transaction) => Promise<string>);
  }
): Promise<void> => {
  const { message } = args;
  return answerWithText({
    ...args,
    target: {
      place: message.place,
      thread: message.thread ?? '',
      beside: true,
    },
  });
};

/** Whether a person bound the address to someone else, who alone releases it. */
const heldByAnother = (args: {
  address: AddressRow | null;
  actorDbId: number;
}): boolean => {
  const { address } = args;
  if (!address || address.actorId === null || !address.actorBound) return false;
  return address.actorId !== args.actorDbId;
};

/** What a code earns the address that sent it: the question, or why none. */
const askToConfirm = async (
  args: Linking & { code: string; transaction: Transaction }
): Promise<string> => {
  const { address, code, identifier, row, transaction } = args;
  const place = placeOfLink(args);
  await closeQuestions({ ...place, transaction });
  if (await guessedTooOften({ ...place, transaction })) {
    return linkLine({ line: 'limited', language: args.language });
  }
  const link = await claimLinkCode({
    ...place,
    code,
    projectId: row.channel.projectId,
    askedInboundId: row.id as number,
    transaction,
  });
  if (!link) {
    await db.ChannelLinkGuess.create(
      { channelId: row.channelId, identifier, guessedAt: new Date() },
      { transaction }
    );
    return linkLine({ line: 'invalid', language: args.language });
  }
  const language = languageOfLink({ link, channelLanguage: args.language });
  const actorDbId = link.actorId;
  if (heldByAnother({ address, actorDbId })) {
    await link.update({ status: 'spent' }, { transaction });
    return linkLine({ line: 'held', language });
  }
  const account = await accountLabelOf({ actorDbId, transaction });
  if (address?.actorId === actorDbId) {
    await link.update({ status: 'spent' }, { transaction });
    return accountLine({ line: 'already', account, language });
  }
  return accountLine({ line: 'question', account, language });
};

/** A code where others read it is over: anyone could send it from their own chat. */
const refuseExposed = async (
  args: Routing & { code: string }
): Promise<void> => {
  const { message, row } = args;
  const link = await burnLinkCode({
    projectId: row.channel.projectId,
    code: args.code,
  });
  if (!message.addressedToBot) {
    return leaveUnanswered({ row, reason: 'link_code_exposed' });
  }
  const linking = await withLanguage({ ...args, link });
  return say({
    ...linking,
    text: linkLine({ line: 'exposed', language: linking.language }),
  });
};

export const isOver = (question: { expiresAt: Date }): boolean => {
  return question.expiresAt.getTime() <= Date.now();
};

/** A question the chat was asked, by the event it answers. */
type Asked = {
  channelId: number;
  askedInboundId: number | null;
  expiresAt: Date;
};

/**
 * Whether the question reached the chat before this message was written, and
 * before it arrived: the only time known where the provider tells none.
 */
const answersTheQuestion = async (args: {
  asked: Asked;
  row: Routing['row'];
  sentAt: number | null;
}): Promise<boolean> => {
  const question = await db.ChannelDelivery.findOne({
    where: {
      channelId: args.asked.channelId,
      messageKey: `inbound:${args.asked.askedInboundId}`,
      status: 'sent',
    },
    attributes: ['updatedAt'],
  });
  if (question === null || question.updatedAt >= args.row.createdAt) {
    return false;
  }
  const { sentAt } = args;
  const askedAt = question.updatedAt.getTime();
  return sentAt === null || askedAt < sentAt + CLOCK_SLACK_MS;
};

/** Whether the message is a yes to the question, in time. */
export const agreesTo = async (
  args: Routing & { asked: Asked }
): Promise<boolean> => {
  const { asked, message, row } = args;
  const { sentAt, text } = message;
  if (!isYes(text) || isOver(asked)) return false;
  return answersTheQuestion({ asked, row, sentAt });
};

/**
 * Gives the address the link's actor, with nothing of what it said before,
 * unless the actor, the link or the address moved on, or the yes is a message
 * already handled, told again as another event.
 */
const bindAddress = async (
  args: Routing & {
    link: ChannelLinkRow;
    address: AddressRow;
    transaction: Transaction;
  }
): Promise<'linked' | 'held' | 'gone'> => {
  const { link, transaction } = args;
  const { KEY_SHARE, NO_KEY_UPDATE } = transaction.LOCK;
  const actor = await db.Actor.findByPk(link.actorId, {
    transaction,
    lock: KEY_SHARE,
  });
  if (!actor) return 'gone';
  await link.reload({ transaction, lock: true });
  if (link.status !== 'confirming' || isOver(link)) return 'gone';
  if (await isReportedBefore(args)) return 'gone';
  const address = await db.Address.findByPk(args.address.id as number, {
    transaction,
    lock: NO_KEY_UPDATE,
    rejectOnEmpty: true,
  });
  const { actorId } = link;
  if (heldByAnother({ address, actorDbId: actorId })) return 'held';
  if (address.actorId !== actorId)
    await detachAddress({ address, transaction });
  await address.update({ actorId, actorBound: true }, { transaction });
  log('bindAddress: link=%d address=%s', link.id, address.publicId);
  return 'linked';
};

const decline = async (args: Linking): Promise<void> => {
  return say({
    ...args,
    text: async (transaction) => {
      await closeQuestions({ ...placeOfLink(args), transaction });
      return linkLine({ line: 'declined', language: args.language });
    },
  });
};

/** The answer, the binding, its notice and the end of the question commit together. */
const confirm = async (
  args: Linking & { link: ChannelLinkRow }
): Promise<void> => {
  const { identifier, language, link, message, row } = args;
  if (!(await agreesTo({ ...args, asked: link }))) return decline(args);
  const address = await ensureAddress({
    channel: row.channel,
    identifier,
    displayName: message.author.displayName,
  });
  return say({
    ...args,
    address,
    text: async (transaction) => {
      const outcome = await bindAddress({ ...args, address, transaction });
      await closeQuestions({ ...placeOfLink(args), transaction });
      if (outcome !== 'linked') {
        const line = outcome === 'held' ? 'held' : 'declined';
        return linkLine({ line, language });
      }
      const actorDbId = link.actorId;
      await queueLinkNotice({ ...args, actorDbId, transaction });
      const account = await accountLabelOf({ actorDbId, transaction });
      return accountLine({ line: 'linked', account, language });
    },
  });
};

/** The message as an agent may read it: a quoted code is never passed on. */
const withoutQuotedCode = (routing: Routing): Routing => {
  const { message } = routing;
  if (linkCodeIn(message.quotedText) === null) return routing;
  return { ...routing, message: { ...message, quotedText: null } };
};

/** Takes what one address writes: a code, or the answer to its question. */
const takeFromOne = async (routing: Routing): Promise<Routing | null> => {
  const { message, row } = routing;
  const code = linkCodeIn(message.text);
  if (code !== null) {
    const linking = await withLanguage({ ...routing, link: null });
    await say({
      ...linking,
      text: (transaction) => {
        return askToConfirm({ ...linking, code, transaction });
      },
    });
    return null;
  }
  const link = await openQuestionOf(placeOfLink(routing));
  if (!link) return withoutQuotedCode(routing);
  if (isOver(link) && !isYes(message.text)) {
    await closeQuestions(placeOfLink(routing));
    return withoutQuotedCode(routing);
  }
  log('takeFromOne: inbound=%d answers a question', row.id);
  await confirm({ ...(await withLanguage({ ...routing, link })), link });
  return null;
};

/**
 * Takes the messages that link an address, before anything decides what
 * answers them. Resolves the routing of any other, or `null` for one it took.
 */
export const takeLinkMessage = async (
  routing: Routing
): Promise<Routing | null> => {
  const { message, surface } = routing;
  if (surface.audience === 'many') {
    const code = linkCodeIn(message.text) ?? linkCodeIn(message.quotedText);
    if (code === null) return routing;
    await refuseExposed({ ...routing, code });
    return null;
  }
  return takeFromOne(routing);
};
