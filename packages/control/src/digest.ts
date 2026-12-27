import { createHash } from 'node:crypto';

import { canonicalJson, type JsonValue } from './json';
import type { Committed } from './supervision/types';

const SALT_BYTES = 16;

/**
 * For content that names nobody: a kind, the header of a supervision, a record.
 */
export const digest = (value: JsonValue): string => {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
};

export const requireSalt = (salt: Uint8Array): void => {
  if (salt.byteLength === SALT_BYTES) return;
  throw new RangeError(`a salt has ${SALT_BYTES} bytes`);
};

/**
 * For content somebody wrote, or that says who they are. Without the salt a
 * value with few possibilities is found by trying each one.
 */
export const commit = (args: {
  value: JsonValue;
  salt: Uint8Array;
}): string => {
  requireSalt(args.salt);
  const hash = createHash('sha256')
    .update(args.salt)
    .update(canonicalJson(args.value));
  return `sha256s:${hash.digest('hex')}`;
};

/** What the first record of a supervision follows. */
export const genesis = (header: {
  supervision_id: string;
  kind_digest: string;
  evaluator: string;
  config_commitment: string;
  creator: Committed;
  created_at: string;
}): string => {
  return digest(header);
};
