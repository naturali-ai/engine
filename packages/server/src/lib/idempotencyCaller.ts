import type { AuthUser } from '../Context';
import { actsForOf } from './actsFor';
import { identifiedPrincipal } from './identifiedPrincipal';
import { stableDigest } from './stableDigest';

/**
 * Whose a key is, where a key is its caller's own: who presents the
 * credential, whichever one they use, whom the request acts for and the actor
 * it serves. One credential speaks for many people through the last two. A
 * digest, so an index holds it at a fixed width.
 */
export const idempotencyCallerOf = async (
  authUser: AuthUser
): Promise<string> => {
  const { identity } = await identifiedPrincipal(authUser);
  return stableDigest({
    identity,
    actsFor: actsForOf(authUser),
    actor: authUser.actor ?? null,
  });
};
