import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { findActorAsNamed } from './actorResolution';
import {
  lockActors,
  moveActorRows,
  stampSignpost,
  type UnionActor,
} from './actorUnionMoves';
import { actorUnions, enqueueUnion } from './actorUnionQueue';
import type { UnionShape } from './actorUnionRules';
import { payerOf } from './callSubject';
import type { Transaction } from './dbTransaction';
import { holdsBalance } from './ledgerAccounts';
import { kickQueue } from './queue';

/**
 * Joins an actor into another of the same person: the person's rows become
 * `into`'s, and `from` stays as an empty signpost whose id names `into`
 * wherever it is still held (`lib/actorResolution.ts`). It cannot be undone,
 * and it asks nothing: its caller proves both are one person.
 *
 * What it does to each place that names an actor is `actorUnionRules.ts`.
 * Everything moves in one transaction; the queue item it enqueues there
 * (`actorUnionWorker.ts`) erases what is not kept and moves what work already
 * running still writes. The signpost and that item are its only record.
 */

const log = createDebug('naturali-engine:actorUnion');

/** Why two actors are not joined; nothing was written. */
export type UnionRefusal =
  | 'actor_not_found'
  | 'same_actor'
  | 'different_projects'
  /** One already leads to another actor. */
  | 'signpost'
  /** One speaks for an agent or a chat, not for a person. */
  | 'backed_by_agent_or_chat'
  /** One was minted for a channel conversation of several people. */
  | 'shared_conversation'
  /** The one that stays goes with an address it was minted for. */
  | 'minted_for_address'
  /** A policy names the id that goes: what it means for the other is unknown. */
  | 'named_by_policy'
  /** Its credit balance is not zero, and nothing says what was purchased. */
  | 'credit_balance';

export type UnionOutcome =
  | { status: 'joined' }
  /** `from` already leads to `into`; nothing was written. */
  | { status: 'already_joined' }
  | { status: 'refused'; reason: UnionRefusal };

type ActorRow = InstanceType<(typeof db)['Actor']>;
type Pair = { from: ActorRow; into: ActorRow; transaction: Transaction };

const isNamedByPolicy = async (args: Pair): Promise<boolean> => {
  const { sequelize } = db;
  const naming = await db.Policy.count({
    where: sequelize.where(
      sequelize.fn(
        'strpos',
        sequelize.cast(sequelize.col('document'), 'text'),
        args.from.publicId
      ),
      { [Op.gt]: 0 }
    ),
    transaction: args.transaction,
  });
  return naming > 0;
};

const holdsSharedConversation = async (args: Pair): Promise<boolean> => {
  const minted = await db.ChannelConversation.count({
    where: { actorId: [args.from.id as number, args.into.id as number] },
    transaction: args.transaction,
  });
  return minted > 0;
};

const isMintedForAddress = async (args: Pair): Promise<boolean> => {
  const addresses = await db.Address.count({
    where: { actorId: args.into.id, actorBound: false },
    transaction: args.transaction,
  });
  return addresses > 0;
};

const holdsCredits = async (args: Pair): Promise<boolean> => {
  const { id, publicId } = args.from;
  const payer = payerOf({
    actor: { id: id as number, publicId },
    actorGroupPublicId: null,
  });
  if (!payer) return false;
  const { transaction } = args;
  return holdsBalance({ key: payer.accountKey, transaction });
};

const isBacked = (actor: ActorRow): boolean => {
  return actor.agentId !== null || actor.chatId !== null;
};

/** What the rows alone refuse, before anything they hold is read. */
const refusalOfRows = (args: Pair): UnionRefusal | null => {
  const { from, into } = args;
  if (from.id === into.id) return 'same_actor';
  if (from.projectId !== into.projectId) return 'different_projects';
  if (from.mergedIntoId || into.mergedIntoId) return 'signpost';
  if (isBacked(from) || isBacked(into)) return 'backed_by_agent_or_chat';
  return null;
};

const refusalOf = async (
  args: Pair & { shape: UnionShape }
): Promise<UnionRefusal | null> => {
  const { shape } = args;
  const refused = refusalOfRows(args);
  if (refused) return refused;
  if (await holdsSharedConversation(args)) return 'shared_conversation';
  if (await isMintedForAddress(args)) return 'minted_for_address';
  if (await isNamedByPolicy(args)) return 'named_by_policy';
  const owes = shape === 'accounts' && (await holdsCredits(args));
  return owes ? 'credit_balance' : null;
};

const unionActor = (row: ActorRow): UnionActor => {
  return { id: row.id as number, publicId: row.publicId };
};

type UniteArgs = {
  /** The actor that goes, and the one that stays; public ids. */
  from: string;
  into: string;
  /** What `from` is: a chat's contact, or an account of its own. */
  shape: UnionShape;
  /** The caller's own record, written with the union or not at all. */
  within?: (transaction: Transaction) => Promise<void>;
};

const unite = async (
  args: UniteArgs & { transaction: Transaction }
): Promise<UnionOutcome> => {
  const { shape, transaction } = args;
  await lockActors({ publicIds: [args.from, args.into], transaction });
  const from = await findActorAsNamed({ id: args.from, transaction });
  const into = await findActorAsNamed({ id: args.into, transaction });
  if (!from || !into) return { status: 'refused', reason: 'actor_not_found' };
  if (from.mergedIntoId !== null && from.mergedIntoId === into.id) {
    return { status: 'already_joined' };
  }
  const reason = await refusalOf({ from, into, shape, transaction });
  if (reason) return { status: 'refused', reason };

  const move = { from: unionActor(from), into: unionActor(into), transaction };
  await moveActorRows({ ...move, shape });
  await stampSignpost(move);
  await enqueueUnion({ actor: from.publicId, shape, transaction });
  await args.within?.(transaction);
  return { status: 'joined' };
};

export const uniteActors = async (args: UniteArgs): Promise<UnionOutcome> => {
  const outcome = await db.sequelize.transaction((transaction: Transaction) => {
    return unite({ ...args, transaction });
  });
  log('uniteActors: from=%s into=%s %o', args.from, args.into, outcome);
  if (outcome.status === 'joined') kickQueue({ queue: actorUnions });
  return outcome;
};
