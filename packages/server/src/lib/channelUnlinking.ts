import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { detachAddress } from './channelErasure';
import { accountLabelOf } from './channelLinkAccount';
import { isYes, linkCodeIn } from './channelLinkCode';
import {
  agreesTo,
  askedByInbound,
  type Linking,
  say,
  withLanguage,
} from './channelLinking';
import { closeQuestions, isOver, LINK_TTL_MS } from './channelLinks';
import { isReportedBefore, type Routing } from './channelRoutingSteps';
import type { AddressRow } from './channelTurnRecord';
import { unlinkLine, unlinkQuestion } from './channelUnlinkLines';
import { isUnlinkRequest } from './channelUnlinkWord';
import type { Transaction } from './dbTransaction';

/**
 * Unlinking an address from its actor by its own person, for every kind. The
 * person writes the word in the linked chat, the chat says what goes and what
 * stays, and only a yes from the same address releases it, as
 * `PATCH /addresses/{address_id}` with `actor_id: null` does.
 */

const log = createDebug('naturali-engine:channel-links');

type QuestionRow = InstanceType<(typeof db)['ChannelUnlinkQuestion']>;

/** How long a question nobody answered is kept. */
const KEPT_MS = 2 * 24 * 60 * 60 * 1000;

type Unlinking = Linking & { address: AddressRow };

/** The actor a person or an operator gave the address; `null` for a minted one. */
const linkedActorOf = (address: AddressRow): number | null => {
  return address.actorBound ? address.actorId : null;
};

const questionPlace = (args: { row: Routing['row']; address: AddressRow }) => {
  return {
    channelId: args.row.channelId,
    addressId: args.address.id as number,
  };
};

/** The address as nothing else changes it until the transaction ends. */
const lockAddress = (args: {
  address: AddressRow;
  transaction: Transaction;
}): Promise<AddressRow | null> => {
  const { address, transaction } = args;
  return db.Address.findByPk(address.id as number, {
    transaction,
    lock: transaction.LOCK.NO_KEY_UPDATE,
  });
};

/** The routing in the language of the link that gave the address its actor. */
const unlinkingOf = async (
  routing: Routing & { address: AddressRow; actorDbId: number }
): Promise<Unlinking> => {
  const { actorDbId, address, ...rest } = routing;
  const link = await db.ActorChannelLink.findOne({
    where: {
      channelId: routing.row.channelId,
      identifier: routing.identifier,
      actorId: actorDbId,
    },
    order: [['id', 'DESC']],
  });
  return { ...(await withLanguage({ ...rest, address, link })), address };
};

/** Asks once: the question replaces any the address left unanswered. */
const ask = async (args: Unlinking): Promise<void> => {
  const { identifier, language, row } = args;
  return say({
    ...args,
    text: async (transaction) => {
      // The question names the actor, so its row is locked too: before the
      // address, as whatever changes an actor and its addresses locks them.
      await db.Actor.findByPk(args.address.actorId as number, {
        attributes: ['id'],
        transaction,
        lock: transaction.LOCK.KEY_SHARE,
      });
      const address = await lockAddress({ ...args, transaction });
      const actorId = address && linkedActorOf(address);
      if (actorId === null) return unlinkLine({ line: 'gone', language });
      const channelDbId = row.channelId;
      await closeQuestions({ channelDbId, identifier, transaction });
      const place = questionPlace(args);
      await db.ChannelUnlinkQuestion.destroy({ where: place, transaction });
      await db.ChannelUnlinkQuestion.create(
        {
          ...place,
          actorId,
          askedInboundId: row.id as number,
          expiresAt: new Date(Date.now() + LINK_TTL_MS),
        },
        { transaction }
      );
      const account = await accountLabelOf({ actorDbId: actorId, transaction });
      return unlinkQuestion({ account, language });
    },
  });
};

/**
 * Releases the address from the actor its person was asked about, with what
 * was said as it, on a yes not handled before. `gone` once it speaks as
 * another, whatever the answer.
 */
const settle = async (
  args: Unlinking & {
    question: QuestionRow;
    agrees: boolean;
    transaction: Transaction;
  }
): Promise<'unlinked' | 'kept' | 'gone'> => {
  const { agrees, question, transaction } = args;
  const address = await lockAddress(args);
  if (!address || linkedActorOf(address) !== question.actorId) return 'gone';
  // Read before the release takes the event that reported the yes.
  if (!agrees || (await isReportedBefore(args))) return 'kept';
  await detachAddress({ address, transaction });
  await address.update({ actorId: null, actorBound: false }, { transaction });
  log('settle: released address=%s', address.publicId);
  return 'unlinked';
};

/** The answer, the release and the end of the question commit together. */
const answer = async (
  args: Unlinking & { question: QuestionRow }
): Promise<void> => {
  const { language, question } = args;
  const agrees = await agreesTo({
    ...args,
    asked: askedByInbound(question),
  });
  return say({
    ...args,
    text: async (transaction) => {
      const line = await settle({ ...args, agrees, transaction });
      await question.destroy({ transaction });
      return unlinkLine({ line, language });
    },
  });
};

/**
 * Takes the messages that unlink an address, before linking and routing read
 * them. Resolves the routing of any other, or `null` for one it took. Where
 * others read, and in a chat linked to no account, the word is any other.
 */
export const takeUnlinkMessage = async (
  routing: Routing
): Promise<Routing | null> => {
  const { address, message, surface } = routing;
  if (surface.audience === 'many' || !address) return routing;
  const linkedActor = linkedActorOf(address);
  if (isUnlinkRequest(message.text) && linkedActor !== null) {
    await ask(
      await unlinkingOf({ ...routing, address, actorDbId: linkedActor })
    );
    return null;
  }
  const question = await db.ChannelUnlinkQuestion.findOne({
    where: questionPlace({ ...routing, address }),
  });
  if (!question) return routing;
  const leftBehind = isOver(question) && !isYes(message.text);
  if (leftBehind || linkCodeIn(message.text) !== null) {
    await question.destroy();
    return routing;
  }
  const actorDbId = question.actorId;
  await answer({
    ...(await unlinkingOf({ ...routing, address, actorDbId })),
    question,
  });
  return null;
};

/** Deletes the questions nobody can answer. */
export const purgeUnlinkQuestions = async (args?: {
  now?: Date;
}): Promise<number> => {
  const now = args?.now ?? new Date();
  const purged = await db.ChannelUnlinkQuestion.destroy({
    where: { expiresAt: { [Op.lt]: new Date(now.getTime() - KEPT_MS) } },
  });
  log('purgeUnlinkQuestions: purged=%d', purged);
  return purged;
};
