import crypto from 'node:crypto';

import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { deliverSignInCode } from './actorSignInCodeDelivery';
import {
  readActorSignInCodesPerProjectPerDay,
  requireActorSignInCodeDelivery,
} from './actorSignInCodeSettings';
import type { Transaction } from './dbTransaction';

const log = createDebug('naturali-engine:actor-auth');

const CODE_TTL_MS = 10 * 60 * 1000;
const ADDRESS_COOLDOWN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const CODES_PER_ADDRESS_PER_DAY = 10;
const MAX_ATTEMPTS = 5;
const EMAIL_MAX_LENGTH = 320;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** An address as codes are keyed and actors identified: trimmed, lowercased. */
export const normalizeSignInEmail = (raw: unknown): string => {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (email.length > EMAIL_MAX_LENGTH || !EMAIL_PATTERN.test(email)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'email must be an email address.',
      {
        field: 'email',
      }
    );
  }
  return email;
};

const hashCode = (args: {
  projectId: number;
  email: string;
  code: string;
}): string => {
  return crypto
    .createHash('sha256')
    .update(`${args.projectId}:${args.email}:${args.code}`)
    .digest('hex');
};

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

/**
 * Issues a fresh code for `email`, replacing any it held, and hands it to the
 * operator's delivery URL. A failed delivery is recorded on the request,
 * never raised: the answer is the same whether the email went out.
 */
export const sendActorSignInCode = async (args: {
  projectId: number;
  projectPublicId: string;
  email: unknown;
}): Promise<void> => {
  const delivery = requireActorSignInCodeDelivery();
  const email = normalizeSignInEmail(args.email);
  const { projectId } = args;
  log('sendActorSignInCode: projectId=%d', projectId);
  const now = new Date();
  await assertProjectBudget({ projectId, now });
  await assertAddressBudget({ projectId, email, now });

  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  const expiresAt = new Date(now.getTime() + CODE_TTL_MS);
  const request = await db.sequelize.transaction(
    async (transaction: Transaction) => {
      const recorded = await db.ActorSignInRequest.create(
        { projectId, email, requestedAt: now, deliveryError: null },
        { transaction }
      );
      await db.ActorSignInCode.destroy({
        where: { projectId, email },
        transaction,
      });
      await db.ActorSignInCode.create(
        {
          projectId,
          email,
          codeHash: hashCode({ projectId, email, code }),
          expiresAt,
        },
        { transaction }
      );
      return recorded;
    }
  );

  const deliveryError = await deliverSignInCode({
    delivery,
    letter: { email, code, projectPublicId: args.projectPublicId, expiresAt },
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
}): Promise<{ codeRowId: number; email: string }> => {
  const email = normalizeSignInEmail(args.email);
  const { projectId } = args;
  log('checkActorSignInCode: projectId=%d', projectId);
  const row = await db.ActorSignInCode.findOne({ where: { projectId, email } });
  if (!row) {
    throw new DomainError('INVALID_TOKEN', 'The sign-in code is not valid.');
  }
  if (row.expiresAt.getTime() <= Date.now()) {
    await row.destroy();
    throw new DomainError('EXPIRED_TOKEN', 'The sign-in code has expired.');
  }
  const given = hashCode({ projectId, email, code: String(args.code ?? '') });
  const matches = crypto.timingSafeEqual(
    Buffer.from(given, 'hex'),
    Buffer.from(row.codeHash, 'hex')
  );
  if (matches) return { codeRowId: row.id as number, email };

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

/** Spends a checked code inside the token's transaction; a code spent meanwhile refuses. */
export const spendActorSignInCode = async (args: {
  codeRowId: number;
  transaction: Transaction;
}): Promise<void> => {
  const spent = await db.ActorSignInCode.destroy({
    where: { id: args.codeRowId },
    transaction: args.transaction,
  });
  if (spent !== 1) {
    throw new DomainError('INVALID_TOKEN', 'The sign-in code is not valid.');
  }
};
