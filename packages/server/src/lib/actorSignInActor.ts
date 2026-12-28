import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { resolveSignInActor } from './actorCreation';
import type { IdentitySource } from './actorIdentityStore';
import { checkActorSignInCode, spendActorSignInCode } from './actorSignInCodes';
import type { Transaction } from './dbTransaction';

const log = createDebug('naturali-engine:actor-auth');

/** The tags of an actor a static code's first sign-in creates. */
const STATIC_CODE_ACTOR_TAGS = { test: 'true' };

type CheckedCode = Awaited<ReturnType<typeof checkActorSignInCode>>;

/**
 * Checks a sign-in code and answers the actor holding `email:<address>`:
 * created when none holds it, unless `createActor` is off, which refuses and
 * leaves the code unspent. The caller spends `checked` once it acts.
 */
export const actorForSignInCode = async (args: {
  projectId: number;
  email: unknown;
  code: unknown;
  createActor: boolean;
  source: IdentitySource;
}): Promise<{ checked: CheckedCode; actorId: string; created: boolean }> => {
  const { projectId } = args;
  const checked = await checkActorSignInCode({
    projectId,
    email: args.email,
    code: args.code,
    purpose: 'sign_in',
  });
  const found = await resolveSignInActor({
    projectId,
    identity: `email:${checked.email}`,
    verifiedEmail: null,
    source: args.source,
    newActor: args.createActor
      ? {
          name: checked.email,
          ...(checked.staticCodeId === null
            ? {}
            : { tags: STATIC_CODE_ACTOR_TAGS }),
        }
      : null,
  });
  if (!found) {
    throw new DomainError(
      'ACTOR_SIGN_IN_IDENTITY_UNKNOWN',
      'No actor of the project holds this address, and the sign-in may not create one.'
    );
  }
  return { checked, ...found };
};

/** Spends a sign-in code for its actor alone, minting no token. */
export const redeemActorSignInCode = async (args: {
  projectId: number;
  email: unknown;
  code: unknown;
  createActor: boolean;
  source: IdentitySource;
}): Promise<{ actor_id: string; created: boolean }> => {
  const { checked, actorId, created } = await actorForSignInCode(args);
  await db.sequelize.transaction((transaction: Transaction) => {
    return spendActorSignInCode({
      codeRowId: checked.codeRowId,
      staticCodeId: checked.staticCodeId,
      transaction,
    });
  });
  log('redeemActorSignInCode: actor=%s created=%s', actorId, created);
  return { actor_id: actorId, created };
};
