/** Who a call is for, by public id: an actor, the group it acts in, or both. */
export type CallParties = {
  actorId: string | null;
  actorGroupId: string | null;
};

/** Whoever pays for a call, and whose subscription it is under. */
export type Subscriber = { type: 'actor' | 'actor_group'; publicId: string };

/** A call in a group's context is the group's, any other its actor's. */
export const subscriberOf = (args: CallParties): Subscriber | null => {
  if (args.actorGroupId) {
    return { type: 'actor_group', publicId: args.actorGroupId };
  }
  return args.actorId ? { type: 'actor', publicId: args.actorId } : null;
};
