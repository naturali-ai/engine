import { DomainError } from '../errors';
import { isHttpUrl } from './httpUrl';

export const DELIVERY_URL_ENV =
  'NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_URL';

const DELIVERY_SECRET_ENV =
  'NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_SECRET';

const DAILY_LIMIT_ENV =
  'NATURALI_ENGINE_ACTOR_SIGN_IN_CODES_PER_PROJECT_PER_DAY';

export const DEFAULT_CODES_PER_PROJECT_PER_DAY = 1000;

export type ActorSignInCodeDelivery = { url: string; secret: string };

/**
 * Where sign-in codes are delivered and the secret their POST is signed
 * with; `null` when no URL is set. Read per call; `loadBootConfig` reads it
 * at boot, so a URL without a secret stops the process.
 */
export const readActorSignInCodeDelivery =
  (): ActorSignInCodeDelivery | null => {
    const url = process.env[DELIVERY_URL_ENV]?.trim();
    if (!url) return null;
    if (!isHttpUrl(url)) {
      throw new Error(`${DELIVERY_URL_ENV} must be an http(s) URL`);
    }
    const secret = process.env[DELIVERY_SECRET_ENV];
    if (!secret) {
      throw new Error(
        `${DELIVERY_SECRET_ENV} is required when ${DELIVERY_URL_ENV} is set: the delivery POST is signed with it`
      );
    }
    return { url, secret };
  };

/** The delivery settings, or the refusal naming the missing one. */
export const requireActorSignInCodeDelivery = (): ActorSignInCodeDelivery => {
  const delivery = readActorSignInCodeDelivery();
  if (!delivery) {
    throw new DomainError(
      'ACTOR_SIGN_IN_CODE_DELIVERY_NOT_CONFIGURED',
      `Emailed sign-in codes need ${DELIVERY_URL_ENV}, the URL this deployment delivers them to; it is not set.`
    );
  }
  return delivery;
};

/** Codes one project may ask for in a day, across every address. */
export const readActorSignInCodesPerProjectPerDay = (): number => {
  const raw = process.env[DAILY_LIMIT_ENV];
  if (raw === undefined || raw === '') return DEFAULT_CODES_PER_PROJECT_PER_DAY;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(
      `${DAILY_LIMIT_ENV} must be a positive integer, got '${raw}'`
    );
  }
  return limit;
};
