/**
 * Resolutions of the codes channels, their routes and addresses raise; merged
 * into `ERROR_RESOLUTIONS`.
 */
export const CHANNEL_RESOLUTIONS: Record<string, string> = {
  UNKNOWN_CHANNEL_KIND:
    'Connect one of `meta.kinds`; {{GET /channel-kinds}} describes each.',
  CHANNEL_ALREADY_CONNECTED:
    'Use the channel already connected to the account, or delete it with {{DELETE /channels/{channel_id}}} first.',
  CHANNEL_CREDENTIALS_REJECTED:
    'Correct what `meta.field` names, with a credential the provider gives for that account, and send it again.',
  CHANNEL_PROVISIONING_FAILED:
    'Correct what the provider says in the message, usually a permission the app lacks or a webhook too many, and connect the channel again.',
  CHANNEL_KEY_REGISTRATION_LIMITED:
    'Connect the channel again after `meta.reset_at`, or send a key the account registered already.',
  CHANNEL_PROVIDER_UNAVAILABLE:
    'Send the request again once the provider’s status is good; an answer a contact did not get is in the session of the event.',
  CHANNEL_POST_REJECTED:
    'Look `meta.provider_code` up in the provider’s documentation: it may be the account, its billing or the contact it refuses. If it is the credentials, {{PATCH /channels/{channel_id}}} replaces the credentials.',
  CHANNEL_CONNECTION_REFUSED:
    'Fix what `meta.reason` names at the provider, then send {{PATCH /channels/{channel_id}}}: any update tries the connection again.',
  CHANNEL_TURN_UNANSWERED:
    'Submit the tool outputs sooner, or give the agent tools the server runs.',
  UNKNOWN_SURFACE:
    'Name one of `meta.surfaces`, or omit `surface` to match every one.',
  UNKNOWN_PREDICATE:
    'Use a predicate {{GET /channel-kinds}} lists for the kind, with a value of its `type`.',
  UNKNOWN_CONFIG_KEY:
    'Send only the `config_keys` {{GET /channel-kinds}} lists for the kind and action, each under its `namespace`.',
  ROUTE_CONFLICT:
    'Change `surface` or `match`, or disable the route in `meta.channel_route_id` with {{PATCH /channel-routes/{channel_route_id}}}.',
  SENDER_ROUTE_AGENT_MISMATCH:
    'Answer the route with `message` or `silence`, or with the `meta.action` and `meta.agent_id` the conversation can also reach.',
  CHANNEL_NOT_FOUND: 'Name a channel {{GET /channels}} lists for the project.',
  CHANNEL_NOT_LINKABLE:
    'Enable the channel and its direct messages with {{PATCH /channels/{channel_id}}}, or name another channel.',
  CHANNEL_LINK_CODE_LIMIT:
    'Use the latest code, or ask again once the oldest code of the last day ages out.',
  ACTOR_MINTED_FOR_ADDRESS:
    'Create an actor of your own with {{POST /actors}} and bind that one.',
};
