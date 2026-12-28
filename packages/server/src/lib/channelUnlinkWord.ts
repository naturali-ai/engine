import { wordOf } from './channelLinkCode';

/**
 * What a person writes, alone, in a linked chat to unlink it, by the language
 * a line tells it in. Every one is taken in any language.
 */
export const UNLINK_WORDS = {
  en: 'UNLINK',
  pt: 'DESVINCULAR',
  es: 'DESVINCULAR',
} as const;

const REQUESTS = new Set(Object.values(UNLINK_WORDS).map(wordOf));

/** Whether a text is the word and nothing else. */
export const isUnlinkRequest = (text: string): boolean => {
  return REQUESTS.has(wordOf(text));
};
