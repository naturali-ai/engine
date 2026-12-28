import crypto from 'node:crypto';

import { DomainError } from '../errors';

const EMAIL_MAX_LENGTH = 320;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** `sign_in` codes sign an address in; `link` codes add it to an actor. */
export type ActorCodePurpose = 'sign_in' | 'link';

/** Every sign-in code, delivered or static, has this many digits. */
export const SIGN_IN_CODE_DIGITS = 6;

/**
 * An address as codes are keyed and actors identified: trimmed, lowercased;
 * `null` when it is not one.
 */
export const signInEmailOf = (raw: unknown): string | null => {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return email.length <= EMAIL_MAX_LENGTH && EMAIL_PATTERN.test(email)
    ? email
    : null;
};

/** The same, refusing what is not an address. */
export const normalizeSignInEmail = (raw: unknown): string => {
  const email = signInEmailOf(raw);
  if (email === null) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'email must be an email address.',
      { field: 'email' }
    );
  }
  return email;
};

/**
 * The stored form of a code. Keyed by project, not address, so a static
 * code's hash stays valid when its address changes and is issued as is.
 */
export const hashSignInCode = (args: {
  projectId: number;
  code: string;
}): string => {
  return crypto
    .createHash('sha256')
    .update(`${args.projectId}:${args.code}`)
    .digest('hex');
};
