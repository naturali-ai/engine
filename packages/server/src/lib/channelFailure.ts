import { DomainError } from '../errors';
import { findActor } from './actorResolution';
import { isMintedForAddress } from './addressActor';
import { inLanguage, NEUTRAL_LINE } from './channelLines';
import type { ChannelRow } from './channelRecords';
import type { SpendRefusalCode } from './stepRefusal';
import {
  INTERNAL_FAILURE,
  type StoredError,
  toStoredError,
} from './storedError';

/**
 * What ended a turn, and the one line the contact reads of it
 * (`tests/harness/channelFailureLine.test.mjs`).
 */

/** The reasons an owner may answer in words of their own (`refusal_texts`). */
const REFUSAL_TEXT_REASONS = ['unpayable', 'unlinked'] as const;

type RefusalTextReason = (typeof REFUSAL_TEXT_REASONS)[number];

export type RefusalTexts = Partial<Record<RefusalTextReason, string>>;

type FailureReason =
  /** The turn broke. */
  | 'failed'
  /** The owner's limit or pause, or another party, refused it. */
  | 'limited'
  /** The person it runs for cannot pay. */
  | 'unpayable'
  /** The same, of someone who writes as no account: their chat is not linked. */
  | 'unlinked';

export type TurnFailure = { error: StoredError; reason: FailureReason };

const SPEND_REASONS: Record<SpendRefusalCode, FailureReason> = {
  ACTOR_SPEND_UNPAYABLE: 'unpayable',
  SPEND_LIMIT_REACHED: 'limited',
  SPEND_UNPAYABLE: 'limited',
};

const REASONS: ReadonlyMap<string, FailureReason> = new Map([
  ...Object.entries(SPEND_REASONS),
  ['PROJECT_PAUSED', 'limited'],
  ['QUOTA_EXCEEDED', 'limited'],
  ['QUOTA_STORAGE_EXCEEDED', 'limited'],
  ['SHARE_CAP_EXCEEDED', 'limited'],
  ['MODEL_NOT_PRICED', 'limited'],
]);

/** Whether who could not pay is only a chat's contact, not an account. */
const isUnlinked = async (refusal: DomainError): Promise<boolean> => {
  const publicId = refusal.meta?.actor_id;
  if (typeof publicId !== 'string') return false;
  const actor = await findActor({ where: { publicId }, attributes: ['id'] });
  return (
    actor !== null && isMintedForAddress({ actorDbId: actor.id as number })
  );
};

const reasonOf = async (error: unknown): Promise<FailureReason> => {
  if (!(error instanceof DomainError)) return 'failed';
  if (error.relayed) return 'limited';
  const reason = REASONS.get(error.code) ?? 'failed';
  return reason === 'unpayable' && (await isUnlinked(error))
    ? 'unlinked'
    : reason;
};

export const failureOf = async (error: unknown): Promise<TurnFailure> => {
  return {
    error: toStoredError({
      error,
      opaque: INTERNAL_FAILURE,
      label: 'channel turn',
    }),
    reason: await reasonOf(error),
  };
};

/** The owner's words for each reason; `null` leaves the neutral line. */
const OWNER_LINES: Record<
  FailureReason,
  (channel: LineSource) => string | null | undefined
> = {
  failed: ({ onErrorText }) => {
    return onErrorText;
  },
  limited: () => {
    return null;
  },
  unpayable: ({ refusalTexts }) => {
    return refusalTexts?.unpayable;
  },
  unlinked: ({ refusalTexts }) => {
    return refusalTexts?.unlinked ?? refusalTexts?.unpayable;
  },
};

type LineSource = Pick<ChannelRow, 'onErrorText' | 'refusalTexts'>;

/**
 * What the contact reads. The neutral line says nothing of why: the reason is
 * the channel owner's to tell, in their own words.
 */
export const failureLineOf = (args: {
  channel: LineSource;
  reason: FailureReason;
  language: string | null;
}): string => {
  return (
    OWNER_LINES[args.reason](args.channel) ??
    inLanguage({ line: NEUTRAL_LINE, language: args.language })
  );
};

/** One reading of `refusal_texts`, wherever it is written. */
export const parseRefusalTexts = (value: unknown): RefusalTexts | null => {
  if (value === undefined || value === null) return null;
  const refuse = (field: string, message: string): never => {
    throw new DomainError('VALIDATION_FAILED', message, { field });
  };
  if (typeof value !== 'object' || Array.isArray(value)) {
    return refuse('refusal_texts', '`refusal_texts` must be an object.');
  }
  const texts: RefusalTexts = {};
  for (const [key, text] of Object.entries(value)) {
    const field = `refusal_texts.${key}`;
    const reason = REFUSAL_TEXT_REASONS.find((known) => {
      return known === key;
    });
    if (!reason) {
      return refuse(
        field,
        `\`${field}\` is not a reason: it is one of ${REFUSAL_TEXT_REASONS.join(', ')}.`
      );
    }
    if (typeof text !== 'string' || !text.trim()) {
      return refuse(field, `\`${field}\` must be a text.`);
    }
    texts[reason] = text;
  }
  return texts;
};
