import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import {
  findActorIdentity,
  identityAlreadyLinked,
  type IdentitySource,
  linkIdentityInTransaction,
} from './actorIdentityStore';
import { actorIncludes, type ActorRow, actors, mapActor } from './actors';
import type { Transaction } from './dbTransaction';
import type { SystemTags } from './tags';
import { isUniqueViolation } from './uniqueViolation';

const log = createDebug('naturali-engine:actors');

type NewActor = {
  projectId: number;
  name: string;
  instructions?: string | null;
  agentId?: number | null;
  chatId?: number | null;
  /** Set on the actor only when this call creates it. */
  tags?: Record<string, string>;
  /** The operator's keys, set only when this call creates it. */
  systemTags?: SystemTags;
};

/** Inserts the actor and, for an `external_id`, links it as an identity. */
const insertActor = async (args: {
  actor: NewActor;
  externalId?: string;
  source: IdentitySource;
  transaction: Transaction;
}) => {
  const actor = await db.Actor.create(
    {
      projectId: args.actor.projectId,
      name: args.actor.name,
      externalId: args.externalId,
      instructions: args.actor.instructions ?? null,
      agentId: args.actor.agentId ?? null,
      chatId: args.actor.chatId ?? null,
      ...(args.actor.tags ? { tags: args.actor.tags } : {}),
      ...(args.actor.systemTags ? { systemTags: args.actor.systemTags } : {}),
    },
    { transaction: args.transaction }
  );
  if (args.externalId !== undefined) {
    await linkIdentityInTransaction({
      projectId: args.actor.projectId,
      actorRowId: actor.id as number,
      identity: args.externalId,
      source: args.source,
      transaction: args.transaction,
    });
  }
  return actor;
};

/** An actor the engine creates for what a row names, linked in its transaction. */
export const mintActor = (args: {
  projectId: number;
  name: string;
  transaction: Transaction;
}): Promise<InstanceType<(typeof db)['Actor']>> => {
  log('mintActor: projectId=%d', args.projectId);
  const { transaction, ...actor } = args;
  return insertActor({
    actor,
    source: { type: 'caller', principal: null },
    transaction,
  });
};

export const createActor = async (
  args: NewActor & { externalId?: string; source: IdentitySource }
) => {
  log('createActor %o', args);

  const actor = await db.sequelize.transaction(
    async (transaction: Transaction) => {
      const { externalId } = args;
      if (
        externalId !== undefined &&
        (await findActorIdentity({
          projectId: args.projectId,
          identity: externalId,
          transaction,
        }))
      ) {
        throw identityAlreadyLinked(externalId);
      }
      return insertActor({
        actor: args,
        externalId,
        source: args.source,
        transaction,
      });
    }
  );

  const created = await actors.reload(actor);

  log('createActor: created actor id=%s', created.publicId);
  return mapActor(created);
};

type SignInIdentities = {
  projectId: number;
  identity: string;
  /** `email:<address>` when the sign-in proved one beside `identity`. */
  verifiedEmail: string | null;
  source: IdentitySource;
};

/**
 * The actor holding `identity`, else the one holding `verifiedEmail`, linking
 * to it whichever of the two no actor holds: neither ever moves.
 */
const claimHeldActor = async (
  args: SignInIdentities & { transaction: Transaction }
): Promise<number | null> => {
  const { projectId, identity, verifiedEmail, source, transaction } = args;
  const find = (wanted: string) => {
    return findActorIdentity({ projectId, identity: wanted, transaction });
  };
  const held = await find(identity);
  const byEmail = verifiedEmail === null ? null : await find(verifiedEmail);
  const actorRowId = held?.actorId ?? byEmail?.actorId ?? null;
  if (actorRowId === null) return null;
  const link = (linked: string) => {
    return linkIdentityInTransaction({
      projectId,
      actorRowId,
      identity: linked,
      source,
      transaction,
    });
  };
  if (!held) await link(identity);
  if (verifiedEmail !== null && !byEmail) await link(verifiedEmail);
  return actorRowId;
};

/**
 * Runs `attempt` in a transaction, again when a racing request wrote one of
 * its two identities first: each lost race leaves one more to be found.
 */
const settlingRaces = async <Result>(
  attempt: (transaction: Transaction) => Promise<Result>
): Promise<Result> => {
  for (let lost = 0; lost < 2; lost += 1) {
    try {
      return await db.sequelize.transaction(attempt);
    } catch (error) {
      const raced =
        isUniqueViolation(error) ||
        (error instanceof DomainError &&
          error.code === 'IDENTITY_ALREADY_LINKED');
      if (!raced) throw error;
      log('settlingRaces: lost %d', lost + 1);
    }
  }
  return db.sequelize.transaction(attempt);
};

const findOrCreateHolder = (
  args: SignInIdentities & { newActor: Omit<NewActor, 'projectId'> }
): Promise<{ actorRowId: number; created: boolean }> => {
  const { projectId, identity, verifiedEmail, source } = args;
  return settlingRaces(async (transaction) => {
    const held = await claimHeldActor({ ...args, transaction });
    if (held !== null) return { actorRowId: held, created: false };
    const actor = await insertActor({
      actor: { ...args.newActor, projectId },
      externalId: identity,
      source,
      transaction,
    });
    const actorRowId = actor.id as number;
    if (verifiedEmail !== null) {
      await linkIdentityInTransaction({
        projectId,
        actorRowId,
        identity: verifiedEmail,
        source,
        transaction,
      });
    }
    return { actorRowId, created: true };
  });
};

/**
 * The actor holding the identity `externalId`, else a new actor with it as
 * its `external_id` and first identity, linked by `source`. `findsOnly` is the
 * one actor (public id) the caller may be answered, `null` for any: another
 * holding the identity is refused, unnamed.
 */
export const findOrCreateActor = async (
  args: NewActor & {
    externalId: string;
    source: IdentitySource;
    findsOnly: string | null;
  }
) => {
  log('findOrCreateActor %o', args);
  const { projectId, externalId, source, findsOnly, ...newActor } = args;
  const { actorRowId, created } = await findOrCreateHolder({
    projectId,
    identity: externalId,
    verifiedEmail: null,
    source,
    newActor,
  });
  const actor: ActorRow = await db.Actor.findByPk(actorRowId, {
    include: actorIncludes(),
    rejectOnEmpty: true,
  });
  log('findOrCreateActor: actor=%s created=%s', actor.publicId, created);
  // Judged on what the settled transaction found, so a race answers the same.
  if (!created && findsOnly !== null && actor.publicId !== findsOnly) {
    throw identityAlreadyLinked(externalId);
  }
  return { actor: mapActor(actor), created };
};

const publicIdOf = async (actorRowId: number): Promise<string> => {
  const actor = await db.Actor.findByPk(actorRowId, {
    attributes: ['publicId'],
    rejectOnEmpty: true,
  });
  return actor.publicId;
};

/**
 * The one place every sign-in finds or creates its actor. `newActor: null`
 * only finds one, and answers `null` when no actor holds either identity.
 */
export const resolveSignInActor = async (
  args: SignInIdentities & {
    newActor: { name: string; tags?: Record<string, string> } | null;
  }
): Promise<{ actorId: string; created: boolean } | null> => {
  const { newActor, ...identities } = args;
  const settled = newActor
    ? await findOrCreateHolder({ ...identities, newActor })
    : {
        actorRowId: await settlingRaces((transaction) => {
          return claimHeldActor({ ...identities, transaction });
        }),
        created: false,
      };
  log('resolveSignInActor: %o', settled);
  if (settled.actorRowId === null) return null;
  return {
    actorId: await publicIdOf(settled.actorRowId),
    created: settled.created,
  };
};

/** The public id of the actor holding `identity`, or `null`. */
export const findActorHolding = async (args: {
  projectId: number;
  identity: string;
}): Promise<string | null> => {
  const held = await db.sequelize.transaction((transaction: Transaction) => {
    return findActorIdentity({ ...args, transaction });
  });
  return held ? publicIdOf(held.actorId) : null;
};
