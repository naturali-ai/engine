import crypto from 'node:crypto';

import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import {
  findActiveStaticCode,
  recordStaticCodeUse,
} from './actorAuthStaticCodes';
import { findActorHolding } from './actorCreation';
import { deliverSignInCode } from './actorSignInCodeDelivery';
import {
  readActorSignInCodesPerProjectPerDay,
  requireActorSignInCodeDelivery,
} from './actorSignInCodeSettings';
import {
  type ActorCodePurpose,
  hashSignInCode,
  normalizeSignInEmail,
  SIGN_IN_CODE_DIGITS,
} from './actorSignInCodeShape';
import type { Transaction } from './dbTransaction';

const log = createDebug('naturali-engine:actor-auth');

const CODE_TTL_MS = 10 * 60 * 1000;
const ADDRESS_COOLDOWN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const CODES_PER_ADDRESS_PER_DAY = 10;
const MAX_ATTEMPTS = 5;
const assertProjectBudget = async (args: { projectId: number; now: Date }) => {
  const dayAgo = new Date(args.now.getTime() - DAY_MS);
  await db.ActorSignInRequest.destroy({
    where: { projectId: args.projectId, requestedAt: { [Op.lt]: dayAgo } },
  });
  const limit = readActorSignInCodesPerProjectPerDay();
  const sent = await db.ActorSignInRequest.count({
    where: { projectId: args.projectId },
  });
  if (sent >= limit) {
    throw new DomainError(
      'ACTOR_SIGN_IN_CODE_PROJECT_LIMIT',
      `This project has asked for ${limit} sign-in codes in the last 24 hours, its limit.`,
      { limit }
    );
  }
};

const assertAddressBudget = async (args: {
  projectId: number;
  email: string;
  now: Date;
}) => {
  const requests = await db.ActorSignInRequest.findAll({
    where: { projectId: args.projectId, email: args.email },
    attributes: ['requestedAt'],
  });
  const cooling = requests.some((request) => {
    return (
      args.now.getTime() - request.requestedAt.getTime() < ADDRESS_COOLDOWN_MS
    );
  });
  if (cooling || requests.length >= CODES_PER_ADDRESS_PER_DAY) {
    throw new DomainError(
      'ACTOR_SIGN_IN_CODE_ADDRESS_LIMIT',
      `This address may ask for one code a minute and ${CODES_PER_ADDRESS_PER_DAY} a day.`
    );
  }
};

const assertBudgets = async (args: {
  projectId: number;
  email: string;
  now: Date;
}) => {
  await assertProjectBudget({ projectId: args.projectId, now: args.now });
  await assertAddressBudget(args);
};

/** Records the request and makes `codeHash` the address's one live code of `purpose`. */
const issueCode = (args: {
  projectId: number;
  email: string;
  purpose: ActorCodePurpose;
  codeHash: string;
  staticCodeId: number | null;
  now: Date;
}) => {
  const { projectId, email, purpose, now } = args;
  return db.sequelize.transaction(async (transaction: Transaction) => {
    const recorded = await db.ActorSignInRequest.create(
      { projectId, email, requestedAt: now, deliveryError: null },
      { transaction }
    );
    await db.ActorSignInCode.destroy({
      where: { projectId, email, purpose },
      transaction,
    });
    await db.ActorSignInCode.create(
      {
        projectId,
        email,
        purpose,
        codeHash: args.codeHash,
        expiresAt: new Date(now.getTime() + CODE_TTL_MS),
        staticCodeId: args.staticCodeId,
      },
      { transaction }
    );
    return recorded;
  });
};

/**
 * Whether a code goes out to `email`: with `requireActor`, only to an
 * address an actor holds. Asked after the limits, and an address that gets
 * nothing is still recorded, so the answer never says which addresses are
 * actors.
 */
const reachesActor = async (args: {
  projectId: number;
  email: string;
  requireActor: boolean;
  now: Date;
}): Promise<boolean> => {
  if (!args.requireActor) return true;
  const held = await findActorHolding({
    projectId: args.projectId,
    identity: `email:${args.email}`,
  });
  if (held !== null) return true;
  await db.ActorSignInRequest.create({
    projectId: args.projectId,
    email: args.email,
    requestedAt: args.now,
    deliveryError: null,
  });
  return false;
};

/**
 * Issues a code of `purpose` for `email`, replacing the one of that purpose it
 * held: for sign-in, its unexpired static code, delivered nowhere; else a
 * fresh one handed to the operator's delivery URL. A failed delivery is
 * recorded on the request, never raised: the answer is the same whether the
 * email went out. Both purposes share the address's limits.
 */
export const sendActorSignInCode = async (args: {
  projectId: number;
  projectPublicId: string;
  email: unknown;
  purpose: ActorCodePurpose;
  requireActor: boolean;
}): Promise<void> => {
  const email = normalizeSignInEmail(args.email);
  const { projectId, purpose, requireActor } = args;
  log('sendActorSignInCode: projectId=%d purpose=%s', projectId, purpose);
  const now = new Date();
  const staticCode =
    purpose === 'sign_in'
      ? await findActiveStaticCode({ projectId, email })
      : null;
  if (staticCode) {
    await assertBudgets({ projectId, email, now });
    if (!(await reachesActor({ projectId, email, requireActor, now }))) return;
    await issueCode({
      projectId,
      email,
      purpose,
      codeHash: staticCode.codeHash,
      staticCodeId: Number(staticCode.id),
      now,
    });
    return;
  }
  const delivery = requireActorSignInCodeDelivery();
  await assertBudgets({ projectId, email, now });
  if (!(await reachesActor({ projectId, email, requireActor, now }))) return;
  const code = crypto
    .randomInt(0, 10 ** SIGN_IN_CODE_DIGITS)
    .toString()
    .padStart(SIGN_IN_CODE_DIGITS, '0');
  const request = await issueCode({
    projectId,
    email,
    purpose,
    codeHash: hashSignInCode({ projectId, code }),
    staticCodeId: null,
    now,
  });
  const deliveryError = await deliverSignInCode({
    delivery,
    letter: {
      email,
      code,
      purpose,
      projectPublicId: args.projectPublicId,
      expiresAt: new Date(now.getTime() + CODE_TTL_MS),
    },
  });
  if (deliveryError) await request.update({ deliveryError });
};

/**
 * The live code `email` holds, when `code` matches it; spent by
 * `spendActorSignInCode` only once a token is issued. A wrong guess counts,
 * and the fifth destroys the code.
 */
export const checkActorSignInCode = async (args: {
  projectId: number;
  email: unknown;
  code: unknown;
  purpose: ActorCodePurpose;
}): Promise<{
  codeRowId: number;
  email: string;
  staticCodeId: number | null;
}> => {
  const email = normalizeSignInEmail(args.email);
  const { projectId, purpose } = args;
  log('checkActorSignInCode: projectId=%d purpose=%s', projectId, purpose);
  const row = await db.ActorSignInCode.findOne({
    where: { projectId, email, purpose },
  });
  if (!row) {
    throw new DomainError('INVALID_TOKEN', 'The sign-in code is not valid.');
  }
  if (row.expiresAt.getTime() <= Date.now()) {
    await row.destroy();
    throw new DomainError('EXPIRED_TOKEN', 'The sign-in code has expired.');
  }
  const given = hashSignInCode({ projectId, code: String(args.code ?? '') });
  const matches = crypto.timingSafeEqual(
    Buffer.from(given, 'hex'),
    Buffer.from(row.codeHash, 'hex')
  );
  if (matches) {
    return {
      codeRowId: row.id as number,
      email,
      staticCodeId: row.staticCodeId,
    };
  }

  await row.increment('attempts');
  await row.reload();
  if (row.attempts >= MAX_ATTEMPTS) {
    await row.destroy();
    throw new DomainError(
      'TOO_MANY_ATTEMPTS',
      'Too many wrong guesses: the sign-in code is spent.'
    );
  }
  throw new DomainError('INVALID_TOKEN', 'The sign-in code is not valid.');
};

/**
 * Spends a checked code inside the token's transaction, counting a use of
 * the static code it was issued from; a code spent meanwhile refuses.
 */
export const spendActorSignInCode = async (args: {
  codeRowId: number;
  staticCodeId: number | null;
  transaction: Transaction;
}): Promise<void> => {
  const spent = await db.ActorSignInCode.destroy({
    where: { id: args.codeRowId },
    transaction: args.transaction,
  });
  if (spent !== 1) {
    throw new DomainError('INVALID_TOKEN', 'The sign-in code is not valid.');
  }
  if (args.staticCodeId !== null) {
    await recordStaticCodeUse({
      id: args.staticCodeId,
      transaction: args.transaction,
    });
  }
};
