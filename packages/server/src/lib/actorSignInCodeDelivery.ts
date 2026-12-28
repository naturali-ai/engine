import { signTimestampedWebhookPayload } from '@ttoss/auth-core';
import createDebug from 'debug';

import type { ActorSignInCodeDelivery } from './actorSignInCodeSettings';
import type { ActorCodePurpose } from './actorSignInCodeShape';
import { withOutboundToolHeaders } from './causationHeader';
import { signatureHeader } from './hmacSignature';
import type { OwnStoredError } from './storedError';
import { isTimeoutError } from './timeoutError';

const log = createDebug('naturali-engine:actor-auth');

const DELIVERY_TIMEOUT_MS = 10_000;

/** What the operator's delivery URL receives: everything it needs to send the email. */
export type SignInCodeLetter = {
  email: string;
  code: string;
  purpose: ActorCodePurpose;
  projectPublicId: string;
  expiresAt: Date;
};

/** One signed `POST` to the operator's URL; answers why it failed, or `null`. */
export const postToDeliveryUrl = async (args: {
  delivery: ActorSignInCodeDelivery;
  body: Record<string, string | null>;
}): Promise<string | null> => {
  const payload = JSON.stringify(args.body);
  try {
    const response = await fetch(args.delivery.url, {
      method: 'POST',
      headers: withOutboundToolHeaders({
        'content-type': 'application/json',
        [signatureHeader()]: signTimestampedWebhookPayload({
          payload,
          secret: args.delivery.secret,
        }),
      }),
      body: payload,
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response.ok ? null : `HTTP ${response.status}`;
  } catch (error) {
    return isTimeoutError({ error })
      ? `request timed out after ${DELIVERY_TIMEOUT_MS}ms`
      : 'request failed';
  }
};

/**
 * One signed `POST` of a sign-in code to the operator's URL. No retry: a
 * person who got no email asks for another code. Answers the failure to
 * record, or `null`; neither it nor the log line carries the code.
 */
export const deliverSignInCode = async (args: {
  delivery: ActorSignInCodeDelivery;
  letter: SignInCodeLetter;
}): Promise<OwnStoredError | null> => {
  const { letter } = args;
  log('deliverSignInCode: project=%s', letter.projectPublicId);
  const detail = await postToDeliveryUrl({
    delivery: args.delivery,
    body: {
      email: letter.email,
      code: letter.code,
      purpose: letter.purpose,
      project_id: letter.projectPublicId,
      expires_at: letter.expiresAt.toISOString(),
    },
  });
  if (detail === null) return null;
  log(
    'deliverSignInCode: project=%s failed: %s',
    letter.projectPublicId,
    detail
  );
  return {
    code: 'ACTOR_SIGN_IN_CODE_DELIVERY_FAILED',
    message: `The sign-in code could not be handed to the delivery URL: ${detail}`,
  };
};
