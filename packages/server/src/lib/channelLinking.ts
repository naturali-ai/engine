import createDebug from 'debug';

import { db } from '../db';
import { mintedActorOf } from './addressActor';
import { findAddress } from './channelConversations';
import { answerWithText } from './channelFixedText';
import { accountLabelOf } from './channelLinkAccount';
import { isYes, linkCodeIn } from './channelLinkCode';
import { eraseHeld } from './channelLinkErasure';
import { accountLine, linkLine } from './channelLinkLines';
import {
  bindingLinkOf,
  burnLinkCode,
  type ChannelLinkRow,
  claimLinkCode,
  closeQuestions,
  guessedTooOften,
  openQuestionOf,
  type OwnedLinkRow,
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

type Linking = Routing & { language: string | null };

/**
 * How far a provider's time may read before the one here for the same moment:
 * under a second, for one told in whole seconds, and two between the clocks.
 */
const CLOCK_SLACK_MS = 3000;

const placeOfLink = ({ row, identifier }: Routing) => {
  return { channelDbId: row.channelId, identifier };
};

/** The language of what would have answered the message. */
const withLanguage = async (routing: Routing): Promise<Linking> => {
  const { address, definition, message, row } = routing;
  const { action } = await resolveChannelAction({
    definition,
    channel: row.channel,
    surface: message.surface,
    address,
    attributes: message.attributes,
    senderIdentifier: senderIdentifierOf({ definition, message }),
  });
  return { ...routing, language: action.language };
};

const say = (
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
  const { address, code, identifier, language, row, transaction } = args;
  const place = placeOfLink(args);
  await closeQuestions({ ...place, transaction });
  if (await guessedTooOften({ ...place, transaction })) {
    return linkLine({ line: 'limited', language });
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
    return linkLine({ line: 'invalid', language });
  }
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
  await burnLinkCode({ projectId: row.channel.projectId, code: args.code });
  if (!message.addressedToBot) {
    return leaveUnanswered({ row, reason: 'link_code_exposed' });
  }
  const linking = await withLanguage(args);
  return say({
    ...linking,
    text: linkLine({ line: 'exposed', language: linking.language }),
  });
};

const isOver = (link: ChannelLinkRow): boolean => {
  return link.expiresAt.getTime() <= Date.now();
};

/**
 * Whether the question reached the chat before this message was written, and
 * before it arrived: the only time known where the provider tells none.
 */
const answersTheQuestion = async (args: {
  link: ChannelLinkRow;
  row: Routing['row'];
  sentAt: number | null;
}): Promise<boolean> => {
  const question = await db.ChannelDelivery.findOne({
    where: {
      channelId: args.link.channelId,
      messageKey: `inbound:${args.link.askedInboundId}`,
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

/**
 * Gives the address the link's actor. The link stays `binding`, with what is
 * left to erase of an address that spoke as another, until the chat is told.
 */
const writeBinding = async (
  args: Routing & {
    link: OwnedLinkRow;
    bound: AddressRow | null;
    transaction: Transaction;
  }
): Promise<void> => {
  const { bound, identifier, link, message, row, transaction } = args;
  const { kind, projectId } = row.channel;
  const { actorId } = link;
  const erases = bound !== null && bound.actorId !== actorId;
  const [minted] = erases
    ? mintedActorOf({
        actor: await bound.$get('actor', { transaction }),
        actorBound: bound.actorBound,
      })
    : [];
  const columns = { actorId, actorBound: true };
  if (bound) await bound.update(columns, { transaction });
  else {
    const { displayName } = message.author;
    await db.Address.create(
      { projectId, identifier, kind, displayName, ...columns },
      { transaction }
    );
  }
  await link.update(
    {
      status: 'binding',
      confirmedInboundId: row.id as number,
      erases,
      mintedActorPublicId: minted ?? null,
    },
    { transaction }
  );
};

/**
 * Binds the address, unless the actor, the link or the address moved on, or
 * the yes is a message already handled, told again as another event.
 */
const bindAddress = async (
  args: Routing & { link: OwnedLinkRow; transaction: Transaction }
): Promise<'linked' | 'held' | 'gone'> => {
  const { identifier, link, row, transaction } = args;
  const actor = await db.Actor.findByPk(link.actorId, {
    transaction,
    lock: true,
  });
  if (!actor) return 'gone';
  await link.reload({ transaction, lock: true });
  if (link.status !== 'confirming' || isOver(link)) return 'gone';
  if (await isReportedBefore(args)) return 'gone';
  const bound = await db.Address.findOne({
    where: { projectId: row.channel.projectId, identifier },
    transaction,
    lock: true,
  });
  if (heldByAnother({ address: bound, actorDbId: link.actorId })) return 'held';
  await writeBinding({ ...args, bound });
  return 'linked';
};

/**
 * Erases what the address held before its link and says it is linked. A crash
 * leaves the link `binding`, and the yes, or the chat's next message, comes
 * back here.
 */
const finishLink = async (
  args: Linking & { link: ChannelLinkRow }
): Promise<void> => {
  const { identifier, language, link, row } = args;
  const { projectId } = row.channel;
  const linked = await eraseHeld(link);
  return say({
    ...args,
    address: await findAddress({ projectId, identifier }),
    text: async (transaction) => {
      const actorDbId = link.actorId;
      await link.update({ status: 'spent' }, { transaction });
      if (!linked || actorDbId === null) {
        return linkLine({ line: 'declined', language });
      }
      const account = await accountLabelOf({ actorDbId, transaction });
      return accountLine({ line: 'linked', account, language });
    },
  });
};

const confirm = async (
  args: Linking & { link: OwnedLinkRow }
): Promise<void> => {
  const { language, link, message, row } = args;
  const { sentAt } = message;
  const outcome =
    isYes(message.text) && (await answersTheQuestion({ link, row, sentAt }))
      ? await db.sequelize.transaction((transaction: Transaction) => {
          return bindAddress({ ...args, transaction });
        })
      : 'gone';
  if (outcome === 'linked') return finishLink(args);
  return say({
    ...args,
    text: async (transaction) => {
      await closeQuestions({ ...placeOfLink(args), transaction });
      return linkLine({
        line: outcome === 'held' ? 'held' : 'declined',
        language,
      });
    },
  });
};

/** The message as an agent may read it: a quoted code is never passed on. */
const withoutQuotedCode = (routing: Routing): Routing => {
  const { message } = routing;
  if (linkCodeIn(message.quotedText) === null) return routing;
  return { ...routing, message: { ...message, quotedText: null } };
};

/**
 * Finishes a link the address said yes to. On its own channel the chat is told
 * so, and `null` is resolved; on another the message goes on, once nothing of
 * the conversation before the link is left to carry on.
 */
const finishBinding = async (routing: Routing): Promise<Routing | null> => {
  const { identifier, row } = routing;
  const { projectId } = row.channel;
  const link = await bindingLinkOf({ projectId, identifier });
  if (!link) return routing;
  if (link.channelId === row.channelId) {
    await finishLink({ ...(await withLanguage(routing)), link });
    return null;
  }
  await eraseHeld(link);
  return { ...routing, address: await findAddress({ projectId, identifier }) };
};

/** Takes what one address writes: a code, or the answer to its question. */
const takeFromOne = async (routing: Routing): Promise<Routing | null> => {
  const { message, row } = routing;
  const code = linkCodeIn(message.text);
  if (code !== null) {
    const linking = await withLanguage(routing);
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
  await confirm({ ...(await withLanguage(routing)), link });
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
  const current = await finishBinding(routing);
  return current && takeFromOne(current);
};
