/**
 * Resolutions of the codes OAuth sign-in, actor identities and emailed-code
 * sign-in raise; merged into `ERROR_RESOLUTIONS`.
 */
export const SIGN_IN_RESOLUTIONS: Record<string, string> = {
  OAUTH_CALLBACK_FAILED:
    'Start the connection again with {{POST /oauth-connections}} and send the person to the new authorize_url; each state is single-use and expires in 10 minutes.',
  OAUTH_IDENTITY_FAILED:
    "Check the OAuth client's identity: `userinfo_url` must answer JSON to the access token its scopes grant, with the account id at `id_path`; then start the sign-in again with {{POST /oauth-connections}}.",
  IDENTITY_ALREADY_LINKED:
    'Sign in with the identity to reach the actor holding it, or unlink it there with {{DELETE /actors/{actor_id}/identities/{identity}}} first.',
  IDENTITY_LAST:
    'Link another identity with {{POST /actors/{actor_id}/identities}} first, or set `allow_last=true` to leave the actor with none.',
  OAUTH_SIGN_IN_IDENTITY_UNKNOWN:
    'Sign the person up another way first, or link the provider account to their actor with {{POST /oauth-connections}} and `link: true`; a sign-in with `create_actor: false` only finds an actor.',
  ACTOR_SIGN_IN_IDENTITY_UNKNOWN:
    'Sign the person up first: verify the code with `create_actor` left `true`, or link `email:<address>` to their actor with {{POST /actors/{actor_id}/identities}}.',
  INVALID_TOKEN:
    'Check the code the person typed, or ask for a new one with {{POST /actor-auth/code}}, or {{POST /actor-auth/link/code}} for a link code; only the latest code of an address works, once, for what it was asked for.',
  EXPIRED_TOKEN:
    'Ask for a new code with {{POST /actor-auth/code}}, or {{POST /actor-auth/link/code}} for a link code.',
  TOO_MANY_ATTEMPTS:
    'Ask for a new code with {{POST /actor-auth/code}}, or {{POST /actor-auth/link/code}} for a link code.',
  SERVED_ACTOR_REQUIRED:
    'Call with the actor access token {{POST /actor-auth/code/verify}} or {{POST /actor-tokens}} returns, or with a project credential and the actor in the `Actor-Id` header, or the On-Behalf-Of assertion of a tool call made for them.',
  ADDRESS_LINK_REQUIRED:
    'Ask for a channel link code with {{POST /actor-auth/link/channel-code}} and have the person send it from the address; a project credential creates addresses and sets `actor_id`.',
  ACTOR_SIGN_IN_CODE_ADDRESS_LIMIT:
    'Wait a minute before asking again for the same address; an address gets at most ten codes a day.',
  ACTOR_SIGN_IN_CODE_PROJECT_LIMIT:
    "Retry once the project's oldest code of the last day ages out, or have the operator raise the project's daily code limit.",
  ACTOR_SIGN_IN_CODE_DELIVERY_NOT_CONFIGURED:
    'Have the operator set the delivery URL and secret of sign-in codes to the endpoint that mails them; the error message names the setting.',
  STATIC_CODE_EXISTS:
    'Change the existing static code with {{PATCH /actor-auth/static-codes/{static_code_id}}}, or delete it first.',
  OAUTH_SIGN_IN_CODE_INVALID:
    'Sign the person in again with {{POST /oauth-connections}} and `sign_in: true`; a code works once, for 5 minutes, with a credential of its project.',
  ACTOR_ISSUER_NOT_CONFIGURED:
    'Set `TOOL_ASSERTION_PRIVATE_KEY` on the deployment to an Ed25519 PEM private key; actor tokens are signed with it.',
  ACTOR_MISMATCH:
    'Pass `actor_id` as `meta.actor_id`, the actor the request serves, or omit it on a listing.',
};
