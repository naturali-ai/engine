import { createHash } from 'node:crypto';

import { canonicalJson, type JsonValue } from './json';

const SALT_BYTES = 16;

/**
 * For content that names nobody: a kind, the header of a supervision, a record.
 */
export const digest = (value: JsonValue): string => {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
};

/**
 * For content somebody wrote, or that says who they are. Without the salt a
 * value with few possibilities is found by trying each one.
 */
export const commit = (args: {
  value: JsonValue;
  salt: Uint8Array;
}): string => {
  if (args.salt.byteLength !== SALT_BYTES) {
    throw new RangeError(`a salt has ${SALT_BYTES} bytes`);
  }
  const hash = createHash('sha256')
    .update(args.salt)
    .update(canonicalJson(args.value));
  return `sha256s:${hash.digest('hex')}`;
};

/** Tells a repeated request from another one that reuses its id. */
export const requestDigest = (args: {
  principal: JsonValue;
  type: string;
  input: JsonValue;
  salt: Uint8Array;
}): string => {
  const { salt, ...value } = args;
  return commit({ value, salt });
};

/** What the first record of a supervision follows. */
export const genesis = (header: {
  supervision_id: string;
  kind_digest: string;
  control: string;
  config_digest: string;
  created_at: string;
}): string => {
  return digest(header);
};
