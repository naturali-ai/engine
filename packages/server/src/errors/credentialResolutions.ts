/** Hints of the refusals the kind of credential decides, which no policy opens. */
export const CREDENTIAL_RESOLUTIONS: Record<string, string> = {
  CREDENTIAL_NARROWED:
    'Write the key, or consent, with a user token or an API key and no `On-Behalf-Of` header; to consent, use a key with no `policy_ids` of its own. Create an actor token from your server, with a project credential serving no actor.',
  USER_CREDENTIAL_REQUIRED:
    'Call it from your server with a user token or an API key. No policy opens it to a credential that belongs to no user, such as an actor access token.',
  ADMIN_CREDENTIAL_REQUIRED:
    "Call it with an admin's user token, or an admin's API key with no `project_id` and no `policy_ids`. No policy opens it to another credential.",
  API_KEY_ORGANIZATION_SCOPE:
    "Name a key of the organization in `meta.scoped_organization` or of a project in it, or call with the user token of the key's owner.",
  SERVED_ACTOR_REFUSED:
    'Call it from your server with a project credential and neither the `On-Behalf-Of` nor the `Actor-Id` header. No policy opens the operation to a request serving an actor.',
  TRIGGER_RECURSION_FORBIDDEN:
    "Fire the trigger from outside the firing's work, with your own credential. To chain from that work, have an event trigger start on what it does; no policy lets the work fire a trigger.",
};
