/**
 * What a `CREDENTIAL_NARROWED` refused to write, named in its `meta.writing`
 * (`credentialNarrowed`, `lib/authorizationDenial.ts`).
 */
export type NarrowedWrite = 'api_key' | 'oauth_consent' | 'actor_token';

/** The hint of a refused actor-token mint; the others keep the code's own. */
export const ACTOR_TOKEN_MINT_RESOLUTION =
  'Create the actor token from your server, with a project credential that serves no actor: not an actor token, a session turn, or an `On-Behalf-Of` assertion naming an actor.';

/** The hint for the write `meta.writing` names; undefined for the code's own. */
export const credentialNarrowedResolution = (
  meta: Record<string, unknown> | undefined
): string | undefined => {
  return meta?.writing === 'actor_token'
    ? ACTOR_TOKEN_MINT_RESOLUTION
    : undefined;
};
