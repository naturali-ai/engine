import createDebug from 'debug';

import { db } from '../db';
import { eraseConversations, mintedActorOf } from './addressActor';
import { findAddress } from './channelConversations';
import { answerWithText } from './channelFixedText';
import { accountLabelOf } from './channelLinkAccount';
import { isYes, linkCodeIn } from './channelLinkCode';
import { accountLine, linkLine } from './channelLinkLines';
import {
  burnLinkCode,
  type ChannelLinkRow,
  claimLinkCode,
  closeQuestions,
  guessedTooOften,
  openLinkOf,
} from './channelLinks';
import { resolveChannelAction } from './channelResolver';
import { leaveUnanswered, type Routing } from './channelRoutingSteps';
import { type AddressRow, senderIdentifierOf } from './channelTurnRecord';
import type { Transaction } from './dbTransaction';

/**
 * Linking an address to a signed-in actor, for every kind. The person sends a
 * code of the actor's from the address, the chat names the account, and only a
 * yes from the same address binds it. No message here reaches an agent.
 */

const log = createDebug('naturali-engine:channel-links');

type Linking = Routing & { language: string | null };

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

/** Whether the question reached the chat before this message was written. */
const answersTheQuestion = async (args: {
  link: ChannelLinkRow;
  row: Routing['row'];
}): Promise<boolean> => {
  const question = await db.ChannelDelivery.findOne({
    where: {
      channelId: args.link.channelId,
      messageKey: `inbound:${args.link.askedInboundId}`,
      status: 'sent',
    },
    attributes: ['updatedAt'],
  });
  return question !== null && question.updatedAt < args.row.createdAt;
};

/**
 * Gives the address the link's actor; the link then holds what is left to
 * erase, for an address that spoke as another.
 */
const writeBinding = async (
  args: Routing & {
    link: ChannelLinkRow;
    bound: AddressRow | null;
    transaction: Transaction;
  }
): Promise<void> => {
  const { bound, identifier, link, message, row, transaction } = args;
  const { kind, projectId } = row.channel;
  const columns = { actorId: link.actorId, actorBound: true };
  if (!bound || bound.actorId === link.actorId) {
    await (bound?.update(columns, { transaction }) ??
      db.Address.create(
        {
          projectId,
          identifier,
          kind,
          displayName: message.author.displayName,
          ...columns,
        },
        { transaction }
      ));
    await link.update({ status: 'spent' }, { transaction });
    return;
  }
  const actor = await bound.$get('actor', { transaction });
  const [minted] = mintedActorOf({ actor, actorBound: bound.actorBound });
  await bound.update(columns, { transaction });
  await link.update(
    { status: 'binding', mintedActorPublicId: minted ?? null },
    { transaction }
  );
};

/** Binds the address, unless the actor, the link or the address moved on. */
const bindAddress = async (
  args: Routing & { link: ChannelLinkRow; transaction: Transaction }
): Promise<'linked' | 'held' | 'gone'> => {
  const { identifier, link, row, transaction } = args;
  const actor = await db.Actor.findByPk(link.actorId, {
    transaction,
    lock: true,
  });
  if (!actor) return 'gone';
  await link.reload({ transaction, lock: true });
  if (link.status !== 'confirming' || isOver(link)) return 'gone';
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
 * leaves the link `binding`, and the address's next message comes back here
 * before anything runs in the conversation to erase.
 */
const finishLink = async (
  args: Linking & { link: ChannelLinkRow }
): Promise<void> => {
  const { identifier, language, link, row } = args;
  const { projectId } = row.channel;
  const address = await findAddress({ projectId, identifier });
  // Released or moved by its operator meanwhile: what it holds is not the link's.
  const linked = address?.actorId === link.actorId;
  if (linked && link.status === 'binding') {
    const { mintedActorPublicId } = link;
    await eraseConversations({
      row: address,
      minted: mintedActorPublicId === null ? [] : [mintedActorPublicId],
    });
  }
  log(
    'finishLink: channel=%s address=%s',
    row.channel.publicId,
    address?.publicId
  );
  return say({
    ...args,
    address,
    text: async (transaction) => {
      const account = await accountLabelOf({
        actorDbId: link.actorId,
        transaction,
      });
      await link.update(
        { status: 'spent', mintedActorPublicId: null },
        { transaction }
      );
      if (!linked) return linkLine({ line: 'declined', language });
      return accountLine({ line: 'linked', account, language });
    },
  });
};

const confirm = async (
  args: Linking & { link: ChannelLinkRow }
): Promise<void> => {
  const { language, link, row } = args;
  const outcome =
    isYes(args.message.text) && (await answersTheQuestion({ link, row }))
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
 * Takes the messages that link an address, before anything decides what
 * answers them. Resolves the routing of any other, or `null` for one it took.
 */
export const takeLinkMessage = async (
  routing: Routing
): Promise<Routing | null> => {
  const { message, row, surface } = routing;
  const code = linkCodeIn(message.text);
  if (surface.audience === 'many') {
    const exposed = code ?? linkCodeIn(message.quotedText);
    if (exposed === null) return routing;
    await refuseExposed({ ...routing, code: exposed });
    return null;
  }
  const link = await openLinkOf(placeOfLink(routing));
  if (link?.status === 'binding') {
    await finishLink({ ...(await withLanguage(routing)), link });
    return null;
  }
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
  if (!link) return withoutQuotedCode(routing);
  if (isOver(link) && !isYes(message.text)) {
    await closeQuestions(placeOfLink(routing));
    return withoutQuotedCode(routing);
  }
  log('takeLinkMessage: inbound=%d answers a question', row.id);
  await confirm({ ...(await withLanguage(routing)), link });
  return null;
};
