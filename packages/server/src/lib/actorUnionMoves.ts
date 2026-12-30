import createDebug from 'debug';

import { db } from '../db';
import {
  ACTOR_UNION_RULES,
  INDIRECT_ACTOR_REFERENCES,
  type UnionShape,
  type UnionStep,
} from './actorUnionRules';
import { detachAddress } from './channelErasure';
import type { Transaction } from './dbTransaction';
import { emitSubscriptionEvent } from './subscriptions';

/**
 * The writes of a union: each moves what `from` still holds to `into`, so it
 * finds nothing on a repeat and the same statements are the union's and its
 * last pass's. Every one needs both rows locked by its transaction
 * (`lib/actorUnion.ts`).
 */

const log = createDebug('naturali-engine:actorUnion');

/** One of the two actors, by both of its ids. */
export type UnionActor = { id: number; publicId: string };

export type UnionMove = {
  from: UnionActor;
  into: UnionActor;
  shape: UnionShape;
  transaction: Transaction;
};

/** Raw SQL: a moved row keeps its `updated_at`, for nothing in it changed. */
const run = async (args: { move: UnionMove; sql: string }): Promise<void> => {
  const { from, into, transaction } = args.move;
  await db.sequelize.query(args.sql, {
    replacements: {
      from: from.id,
      into: into.id,
      fromId: from.publicId,
      intoId: into.publicId,
    },
    transaction,
  });
};

/**
 * The cases, first held first. One keyed by the actor becomes keyed by the
 * other. Where both hold a reusable case on one playbook and subject, both
 * stay, and the moved one stops being the one a create returns.
 */
const moveCases = async (move: UnionMove): Promise<void> => {
  const { from, into, transaction } = move;
  const cases = await db.PlaybookCase.findAll({
    where: { actorId: from.id },
    order: [['id', 'ASC']],
    transaction,
  });
  const actorSince = new Date();
  const renamed = <T extends string | null>(subject: T) => {
    return subject === from.publicId ? into.publicId : subject;
  };
  for (const row of cases) {
    const reusableSubject = renamed(row.reusableSubject);
    const taken =
      reusableSubject !== null &&
      (await db.PlaybookCase.count({
        where: {
          playbookId: row.playbookId,
          actorId: into.id,
          reusableSubject,
        },
        transaction,
      })) > 0;
    await row.update(
      {
        actorId: into.id,
        subject: renamed(row.subject),
        reusableSubject: taken ? null : reusableSubject,
        actorSince,
      },
      { transaction, silent: true }
    );
  }
};

/**
 * The addresses, as the person's own: the staying actor was minted for none,
 * so giving one away later never deletes it.
 */
const moveAddresses = (move: UnionMove): Promise<void> => {
  return run({
    move,
    sql: `UPDATE addresses SET actor_id = :into, actor_bound = true WHERE actor_id = :from`,
  });
};

/**
 * A chat's addresses, without what was said from them: the rows of their
 * dialogues go now, so the next message opens one of the staying actor's. The
 * sessions, which are this actor's, are the queue item's to erase.
 */
const moveDetachedAddresses = async (move: UnionMove): Promise<void> => {
  const { from, transaction } = move;
  const addresses = await db.Address.findAll({
    where: { actorId: from.id },
    order: [['id', 'ASC']],
    lock: transaction.LOCK.NO_KEY_UPDATE,
    transaction,
  });
  for (const address of addresses) {
    await detachAddress({ address, deletingActorDbId: from.id, transaction });
  }
  await moveAddresses(move);
};

/** Codes and questions that would bind an address to the actor that goes. */
const endChannelLinks = (move: UnionMove): Promise<void> => {
  return run({
    move,
    sql: `UPDATE actor_channel_links SET status = 'spent'
           WHERE actor_id = :from AND status <> 'spent'`,
  });
};

/** Asked to leave an account the address is no longer linked to. */
const endUnlinkQuestions = (move: UnionMove): Promise<void> => {
  return run({
    move,
    sql: `DELETE FROM channel_unlink_questions WHERE actor_id = :from`,
  });
};

/** In a group with both, one membership stays, with the higher role. */
const moveGroupMembers = async (move: UnionMove): Promise<void> => {
  await run({
    move,
    sql: `UPDATE actor_group_members AS own SET role = 'admin'
            FROM actor_group_members AS joined
           WHERE own.actor_id = :into AND joined.actor_id = :from
             AND joined.actor_group_id = own.actor_group_id
             AND joined.role = 'admin'`,
  });
  await run({
    move,
    sql: `DELETE FROM actor_group_members AS joined
           USING actor_group_members AS own
           WHERE joined.actor_id = :from AND own.actor_id = :into
             AND joined.actor_group_id = own.actor_group_id`,
  });
  await run({
    move,
    sql: `UPDATE actor_group_members
             SET actor_id = :into, actor_public_id = :intoId
           WHERE actor_id = :from`,
  });
};

/**
 * The connections of clients the staying actor has none of. The rest stay
 * where they are, unreachable, until the queue item revokes them.
 */
const moveOauthConnections = (move: UnionMove): Promise<void> => {
  return run({
    move,
    sql: `UPDATE oauth_connections AS joined SET actor_id = :into
           WHERE joined.actor_id = :from
             AND NOT EXISTS (SELECT 1 FROM oauth_connections AS own
                              WHERE own.actor_id = :into
                                AND own.oauth_client_id = joined.oauth_client_id)`,
  });
};

const endSignInCodes = (move: UnionMove): Promise<void> => {
  return run({
    move,
    sql: `DELETE FROM oauth_sign_in_codes WHERE actor_id = :from`,
  });
};

/**
 * The tokens, which work started with them runs under, without what renews
 * them: an access token names its actor, so it is refused once the row is
 * another's (`verifyActorAccessToken`).
 */
const moveActorTokens = async (move: UnionMove): Promise<void> => {
  await run({
    move,
    sql: `DELETE FROM actor_token_refresh_tokens
           WHERE actor_token_id IN
                 (SELECT id FROM actor_tokens WHERE actor_id = :from)`,
  });
  await run({
    move,
    sql: `UPDATE actor_tokens SET actor_id = :into WHERE actor_id = :from`,
  });
};

/** Each is announced: what the staying actor has may change with it. */
const moveSubscriptions = async (move: UnionMove): Promise<void> => {
  const { from, transaction } = move;
  const rows = await db.Subscription.findAll({
    where: { actorId: from.id },
    order: [['id', 'ASC']],
    transaction,
  });
  await run({
    move,
    sql: `UPDATE subscriptions SET actor_id = :into WHERE actor_id = :from`,
  });
  const now = new Date();
  for (const row of rows) {
    await emitSubscriptionEvent({
      type: 'subscriptions.updated',
      row,
      now,
      transaction,
    });
  }
};

const STEPS: Record<UnionStep, (move: UnionMove) => Promise<void>> = {
  cases: moveCases,
  addresses: moveAddresses,
  detachedAddresses: moveDetachedAddresses,
  groupMembers: moveGroupMembers,
  oauthConnections: moveOauthConnections,
  signInCodes: endSignInCodes,
  channelLinks: endChannelLinks,
  unlinkQuestions: endUnlinkQuestions,
  actorTokens: moveActorTokens,
  subscriptions: moveSubscriptions,
};

type Indirect = typeof INDIRECT_ACTOR_REFERENCES;

/** The places that name the actor inside a value and that a statement rewrites. */
type Rewritten = {
  [Place in keyof Indirect]: Indirect[Place] extends { shapes: unknown }
    ? Place
    : never;
}[keyof Indirect];

const retag = (table: string): string => {
  return `UPDATE ${table}
             SET system_tags = system_tags || json_build_object('actor', :intoId::text)::jsonb
           WHERE system_tags @> json_build_object('actor', :fromId::text)::jsonb`;
};

const REWRITES: Record<Rewritten, string> = {
  'Memory.systemTags': retag('memories'),
  'Document.systemTags': retag('documents'),
  'Quota.scopeRef': `UPDATE quotas SET scope_ref = :intoId
                      WHERE scope = 'actor' AND scope_ref = :fromId`,
};

const rewrittenIn = (shape: UnionShape): string[] => {
  return (Object.keys(REWRITES) as Rewritten[])
    .filter((place) => {
      const shapes: readonly UnionShape[] =
        INDIRECT_ACTOR_REFERENCES[place].shapes;
      return shapes.includes(shape);
    })
    .map((place) => {
      return REWRITES[place];
    });
};

/** A column a rule moves alone: its row names the staying actor instead. */
const moveColumn = async (args: {
  reference: string;
  move: UnionMove;
}): Promise<void> => {
  const [model, column] = args.reference.split('.');
  const { tableName, rawAttributes } = db.sequelize.model(model);
  const { field } = rawAttributes[column];
  // Every row reference is a foreign key's integer; a public id is text.
  const kind = 'references' in rawAttributes[column] ? '' : 'Id';
  await run({
    move: args.move,
    sql: `UPDATE "${tableName}" SET "${field}" = :into${kind} WHERE "${field}" = :from${kind}`,
  });
};

/** Moves everything `from` holds that its shape's rules give to `into`. */
export const moveActorRows = async (move: UnionMove): Promise<void> => {
  log('moveActorRows: from=%s into=%s', move.from.publicId, move.into.publicId);
  const steps = new Set<UnionStep>();
  for (const [reference, rules] of Object.entries(ACTOR_UNION_RULES)) {
    const rule = rules[move.shape];
    if ('by' in rule) steps.add(rule.by);
    else if (rule.does === 'moves') await moveColumn({ reference, move });
  }
  for (const step of steps) await STEPS[step](move);
  for (const sql of rewrittenIn(move.shape)) await run({ move, sql });
};

/**
 * Empties the row and points it at the other: what a write in flight still put
 * on it goes too.
 */
export const stampSignpost = async (
  move: Omit<UnionMove, 'shape'>
): Promise<void> => {
  await db.Actor.update(
    {
      mergedIntoId: move.into.id,
      name: '',
      externalId: null,
      instructions: null,
      tags: null,
      systemTags: {},
    },
    { where: { id: move.from.id }, transaction: move.transaction }
  );
};

/** Locks both rows, lower id first, so two unions never wait on each other. */
export const lockActors = async (args: {
  publicIds: string[];
  transaction: Transaction;
}): Promise<void> => {
  await db.Actor.findAll({
    where: { publicId: args.publicIds },
    attributes: ['id'],
    order: [['id', 'ASC']],
    lock: args.transaction.LOCK.UPDATE,
    transaction: args.transaction,
  });
};
