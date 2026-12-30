import { DomainError } from '../errors';
import { isPlainObject } from './plainObject';
import { providerMeta, type ProviderWords } from './providerRefusal';
import { type StoredError, toStoredError } from './storedError';

/** Attempts to post one answer, the first included. */
export const DELIVERY_ATTEMPTS = 4;

/** A refusal asking to wait longer than this ends the resends. */
const MAX_RETRY_AFTER_MS = 60_000;

const DEFAULT_RETRY_BASE_MS = 1000;

/** No answer, and what a provider asks to try again: any other refusal is final. */
const isWorthResending = (status: number | null): boolean => {
  return status === null || status === 408 || status === 429 || status >= 500;
};

/** A `Retry-After` header (seconds or an HTTP date) as milliseconds from now. */
export const retryAfterHeaderMs = (value: string | null): number | null => {
  if (value === null || value.trim() === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at - Date.now();
};

/**
 * What a kind's `post` throws when the provider does not take a request:
 * `status` is the provider's, `null` when it gave none. `retryAfterMs` always
 * governs the next attempt; `rateLimitResetMs`, when the rate limit's window
 * resets, only one a `429` refused. `final` is a refusal no resend changes, and
 * `transient` one a resend may, whatever its status.
 */
export const postRefused = (args: {
  status: number | null;
  said: ProviderWords | null;
  retryAfterMs?: number | null;
  rateLimitResetMs?: number | null;
  final?: boolean;
  transient?: boolean;
}): DomainError => {
  const { status } = args;
  const waitMs =
    args.retryAfterMs ??
    (status === 429 ? args.rateLimitResetMs : null) ??
    null;
  const resendable =
    args.final !== true &&
    (args.transient === true || isWorthResending(status)) &&
    (waitMs === null || waitMs <= MAX_RETRY_AFTER_MS);
  const meta = {
    ...providerMeta({ status, said: args.said }),
    ...(waitMs !== null && { retry_after_ms: Math.max(0, waitMs) }),
  };
  return resendable
    ? new DomainError(
        'CHANNEL_PROVIDER_UNAVAILABLE',
        'The provider did not take the message.',
        meta
      )
    : new DomainError(
        'CHANNEL_POST_REJECTED',
        'The provider refused the message.',
        meta
      );
};

/** The failure a post leaves: a thrown value that is no refusal is no answer. */
export const postFailure = (error: unknown): DomainError => {
  if (error instanceof DomainError) return error;
  toStoredError({
    error,
    opaque: { code: 'CHANNEL_PROVIDER_UNAVAILABLE', message: '' },
    label: 'channel post',
  });
  return postRefused({ status: null, said: null });
};

export const isFinalRefusal = (error: DomainError): boolean => {
  return error.code !== 'CHANNEL_PROVIDER_UNAVAILABLE';
};

/** Whether the provider answered no, rather than not now or not at all. */
export const isAnsweredNo = (error: DomainError): boolean => {
  const status = error.meta?.provider_status;
  return (
    error.code === 'CHANNEL_POST_REJECTED' &&
    typeof status === 'number' &&
    !isWorthResending(status)
  );
};

const retryBaseMs = (): number => {
  const configured = Number(process.env.CHANNEL_DELIVERY_RETRY_BASE_MS);
  return process.env.CHANNEL_DELIVERY_RETRY_BASE_MS &&
    Number.isFinite(configured) &&
    configured >= 0
    ? configured
    : DEFAULT_RETRY_BASE_MS;
};

/** The wait before a resend: four times longer each, at least what the provider asked. */
export const resendDelayMs = (args: {
  failures: number;
  error: StoredError | null;
}): number => {
  const base = retryBaseMs() * 4 ** (args.failures - 1);
  const jittered = base * (0.75 + Math.random() * 0.5);
  const asked = isPlainObject(args.error?.meta)
    ? args.error.meta.retry_after_ms
    : undefined;
  return Math.max(jittered, typeof asked === 'number' ? asked : 0);
};
