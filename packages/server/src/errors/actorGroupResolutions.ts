/** Resolutions of the actor group codes; merged into `ERROR_RESOLUTIONS`. */
export const ACTOR_GROUP_RESOLUTIONS: Record<string, string> = {
  ACTOR_GROUP_MEMBERSHIP_REQUIRED:
    'Add the actor to the group with {{PUT /actor-groups/{actor_group_id}/members/{actor_id}}}, or call without the group.',
  ACTOR_GROUP_MISMATCH:
    'Use an actor token of the group the session acts in, or one that names no group, from {{POST /actor-tokens}}.',
  ACTOR_GROUP_ADMIN_REQUIRED:
    'Have an admin of the group make the change, or make the actor one with {{PUT /actor-groups/{actor_group_id}/members/{actor_id}}} and a project credential.',
  ACTOR_GROUP_POLICIES_FORBIDDEN:
    'Set the policies with a project credential, not one serving an actor.',
};
