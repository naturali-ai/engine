import createDebug from 'debug';

import { db } from '../db';
import { ensureAddress } from './channelConversations';
import { answerWithText } from './channelFixedText';
import { accountLabelOf } from './channelLinkAccount';
import {
  bindAddress,
  CasesNotMoved,
  heldByAnother,
  holdingsOf,
  mintedActorOf,
} from './channelLinkBinding';
import { isYes, linkCodeIn } from './channelLinkCode';
import { accountLine, linkLine, questionLine } from './channelLinkLines';
import { queueLinkNotice } from './channelLinkNotice';
import {
  burnLinkCode,
  type ChannelLinkRow,
  claimLinkCode,
  closeQuestions,
  guessedTooOften,
  isOver,
  languageOfLink,
  openQuestionOf,
  recordQuestion,
} from './channelLinks';
import { resolveChannelAction } from './channelResolver';
import { leaveUnanswered, type Routing } from './channelRoutingSteps';
import { type AddressRow, senderIdentifierOf } from './channelTurnRecord';
import type { Transaction } from './dbTransaction';

/**
 * Linking an address to a signed-in actor, for every kind. The person sends a
 * code of the actor's from the address, the chat asks one question, which says
 * what a yes does to what the chat holds, and only a yes from the same address
 * does it (`channelLinkBinding.ts`). No message here reaches an agent.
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

/**
 * Asks about a claimed link, saying what becomes of what the chat holds. The
 * link keeps what was said, for the yes to do no more than that.
 */
const askQuestion = async (
  args: Linking & { link: ChannelLinkRow; transaction: Transaction }
): Promise<string> => {
  const { language, link, transaction } = args;
  const contact = await mintedActorOf(args);
  const stated = await holdingsOf({ contact, transaction });
  await recordQuestion({
    link,
    askedInboundId: args.row.id as number,
    stated,
    transaction,
  });
  const chosen = link.bringCases ? 'bring' : 'erase';
  return questionLine({
    outcome: stated.cases ? chosen : 'none',
    disconnects: stated.connections,
    account: await accountLabelOf({ actorDbId: link.actorId, transaction }),
    language,
  });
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
  if (address?.actorId === actorDbId) {
    await link.update({ status: 'spent' }, { transaction });
    const account = await accountLabelOf({ actorDbId, transaction });
    return accountLine({ line: 'already', account, language });
  }
  return askQuestion({ ...args, link, language });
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

/** A question the chat was asked. */
export type Asked = {
  channelId: number;
  /** The delivery that asked it. */
  messageKey: string;
  expiresAt: Date;
};

/** A question asked as the answer to an event. */
export const askedByInbound = (question: {
  channelId: number;
  askedInboundId: number | null;
  expiresAt: Date;
}): Asked => {
  const { askedInboundId, channelId, expiresAt } = question;
  return { channelId, expiresAt, messageKey: `inbound:${askedInboundId}` };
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
      messageKey: args.asked.messageKey,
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

const decline = async (args: Linking): Promise<void> => {
  return say({
    ...args,
    text: async (transaction) => {
      await closeQuestions({ ...placeOfLink(args), transaction });
      return linkLine({ line: 'declined', language: args.language });
    },
  });
};

/** Ends the question of a link whose cases could not be moved. */
const refuse = async (args: Linking): Promise<void> => {
  return say({
    ...args,
    text: async (transaction) => {
      await closeQuestions({ ...placeOfLink(args), transaction });
      return linkLine({ line: 'refused', language: args.language });
    },
  });
};

type Agreed = Linking & { link: ChannelLinkRow; address: AddressRow };

/**
 * The answer, the binding, what becomes of the chat's cases, its notice and the
 * end of the question, which commit together.
 */
const linkAddress = async (
  args: Agreed & { transaction: Transaction }
): Promise<string> => {
  const { language, link, transaction } = args;
  const outcome = await bindAddress(args);
  if (outcome === 'unstated') return askQuestion(args);
  await closeQuestions({ ...placeOfLink(args), transaction });
  if (outcome !== 'linked') {
    const line = outcome === 'held' ? 'held' : 'declined';
    return linkLine({ line, language });
  }
  const actorDbId = link.actorId;
  await queueLinkNotice({ ...args, actorDbId, transaction });
  const account = await accountLabelOf({ actorDbId, transaction });
  return accountLine({ line: 'linked', account, language });
};

const confirm = async (
  args: Linking & { link: ChannelLinkRow }
): Promise<void> => {
  const { identifier, link, message, row } = args;
  const asked = askedByInbound(link);
  if (!(await agreesTo({ ...args, asked }))) return decline(args);
  const address = await ensureAddress({
    channel: row.channel,
    identifier,
    displayName: message.author.displayName,
  });
  const agreed = { ...args, address };
  try {
    await say({
      ...agreed,
      text: (transaction) => {
        return linkAddress({ ...agreed, transaction });
      },
    });
  } catch (error) {
    // Thrown out of the transaction, so nothing of the link was written.
    if (!(error instanceof CasesNotMoved)) throw error;
    await refuse(agreed);
  }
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
