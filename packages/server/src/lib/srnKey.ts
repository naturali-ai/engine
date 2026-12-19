import { DomainError } from '../errors';

/**
 * A caller-chosen key travels in a URL path and as the last segment of an
 * SRN, so it excludes `/` and the glob characters `*` and `?` a policy
 * pattern reads.
 */
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/;

/** `value` as a key, or `400` naming `noun` (`item`, `account`). */
export const readSrnKey = (args: { value: string; noun: string }): string => {
  if (!KEY_PATTERN.test(args.value)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `'${args.value}' is not an ${args.noun} key: 1–256 characters of letters, digits and . _ : @ -, starting with a letter or digit.`,
      { field: 'key' }
    );
  }
  return args.value;
};
