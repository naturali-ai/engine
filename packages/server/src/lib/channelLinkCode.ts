import crypto from 'node:crypto';

/** The shape of a channel link code, and of the yes that confirms one. */

/** Crockford's base 32: no letter reads as a digit. 256 is a multiple of 32, so a byte maps evenly. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const GROUPS = 4;
const GROUP_LENGTH = 4;

/** Any dash: a phone keyboard may write another than the one shown. */
const DASH = '[-\\u2010-\\u2015\\u2212]';
const LINK_CODE = new RegExp(
  `(?<![\\p{L}\\p{N}])LINK(?:${DASH}[0-9A-Z]{${GROUP_LENGTH}}){${GROUPS}}(?![\\p{L}\\p{N}])`,
  'iu'
);

/** 80 random bits, written `LINK-XXXX-XXXX-XXXX-XXXX`. */
export const generateLinkCode = (): string => {
  const characters = [...crypto.randomBytes(GROUPS * GROUP_LENGTH)].map(
    (byte) => {
      return ALPHABET[byte % ALPHABET.length];
    }
  );
  const groups = Array.from({ length: GROUPS }, (_, group) => {
    const start = group * GROUP_LENGTH;
    return characters.slice(start, start + GROUP_LENGTH).join('');
  });
  return ['LINK', ...groups].join('-');
};

/** The first link code a text writes, as issued; `null` when it writes none. */
export const linkCodeIn = (text: string | null): string | null => {
  const written = text?.match(LINK_CODE)?.[0];
  if (!written) return null;
  return written.replace(new RegExp(DASH, 'gu'), '-').toUpperCase();
};

/**
 * Whether a message others can read ends a code, so no kind drops it
 * unanswered before the shared flow does.
 */
export const endsLinkCode = (text: string): boolean => {
  return linkCodeIn(text) !== null;
};

/** The stored form of a code. */
export const hashLinkCode = (args: {
  projectId: number;
  code: string;
}): string => {
  return crypto
    .createHash('sha256')
    .update(`${args.projectId}:${args.code}`)
    .digest('hex');
};

const YES = new Set(['yes', 'sim', 'si', 'sí']);

/** A text to compare whole: its case and what surrounds it left out. */
export const wordOf = (text: string): string => {
  const word = text.normalize('NFC').toLowerCase();
  return word.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '');
};

/** Whether a text is a yes and nothing else, in any language the question is asked in. */
export const isYes = (text: string): boolean => {
  return YES.has(wordOf(text));
};
