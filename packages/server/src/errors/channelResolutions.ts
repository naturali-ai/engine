/**
 * Resolutions of the codes channels, their routes and addresses raise; merged
 * into `ERROR_RESOLUTIONS`.
 */
export const CHANNEL_RESOLUTIONS: Record<string, string> = {
  UNKNOWN_CHANNEL_KIND:
    'Connect one of `meta.kinds`; {{GET /channel-kinds}} describes each.',
  CHANNEL_ALREADY_CONNECTED:
    'Use the channel already connected to the account, or delete it with {{DELETE /channels/{channel_id}}} first.',
  CHANNEL_KIND_NOT_CONFIGURED:
    'Ask the operator of the deployment to set `meta.setting`.',
  CHANNEL_CREDENTIALS_REJECTED:
    'Copy the credential in `meta.field` again from the provider and send it in `credentials`.',
  CHANNEL_PROVISIONING_FAILED:
    'Read the provider’s own words in the message: an app usually holds too many webhooks, or lacks a permission.',
  CHANNEL_KEY_REGISTRATION_LIMITED:
    'Try again after `meta.reset_at`, or connect with a key the account registered already.',
  CHANNEL_PROVIDER_UNAVAILABLE:
    'Check the provider’s status and try again; an answer that was not sent is in the session of the event.',
  CHANNEL_POST_REJECTED:
    'Check the channel’s credentials and `meta.provider_status`; {{PATCH /channels/{channel_id}}} replaces the credentials.',
  CHANNEL_TURN_UNANSWERED:
    'Submit the tool outputs sooner, or give the agent tools the server runs.',
  CHANNEL_IMPORT_CONFLICT:
    'Import a channel before it is enabled, and name each address, session and actor under the one conversation that holds it.',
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
  ACTOR_MINTED_FOR_ADDRESS:
    'Create an actor of your own with {{POST /actors}} and bind that one.',
};
