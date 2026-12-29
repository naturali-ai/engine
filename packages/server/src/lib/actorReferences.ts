/**
 * Every model column naming an actor and what deleting the actor
 * (`lib/actorDeletion.ts`) does to its rows;
 * `tests/harness/actorReferences.test.mjs` fails on a column missing here.
 */

type ActorReference =
  /** Deleted by a step below, counted under `reported`. */
  | { fate: 'deleted'; reported: string }
  /** Goes with the actor row through its `CASCADE` foreign key. */
  | { fate: 'cascades'; reported?: string }
  /** Its pointer to the actor is cleared; the row stays. */
  | { fate: 'cleared' }
  /** Deleting the actor is refused while a row names it so. */
  | { fate: 'refused'; code: 'ACTOR_OWNS_ACTORS' }
  /** Stays as a record of the project's operation, not the person's data. */
  | { fate: 'kept'; why: string };

/** Keyed `Model.column`. */
export const ACTOR_REFERENCES = {
  'Actor.mergedIntoId': { fate: 'cascades' },
  'Actor.ownerId': { fate: 'refused', code: 'ACTOR_OWNS_ACTORS' },
  'PlaybookCase.actorId': { fate: 'deleted', reported: 'playbook_cases' },
  'Session.actorId': { fate: 'deleted', reported: 'sessions' },
  'Conversation.actorId': { fate: 'deleted', reported: 'conversations' },
  'ConversationMessage.actorId': { fate: 'deleted', reported: 'messages' },
  'Memory.actorId': { fate: 'deleted', reported: 'memories' },
  'OauthConnection.actorId': {
    fate: 'deleted',
    reported: 'oauth_connections',
  },
  'Address.actorId': { fate: 'deleted', reported: 'addresses' },
  'ChannelConversation.actorId': {
    fate: 'deleted',
    reported: 'channel_conversations',
  },
  'ActorToken.actorId': { fate: 'cascades', reported: 'actor_tokens' },
  'ActorIdentity.actorId': { fate: 'cascades', reported: 'identities' },
  'OauthSignInCode.actorId': { fate: 'cascades' },
  'ActorChannelLink.actorId': { fate: 'cascades' },
  'ChannelUnlinkQuestion.actorId': { fate: 'cascades' },
  'ActorGroupMember.actorId': { fate: 'cascades' },
  'ActorGroupMember.actorPublicId': { fate: 'cascades' },
  'Subscription.actorId': { fate: 'cascades' },
  'Document.pendingActorId': { fate: 'cleared' },
  'Generation.startedByActorId': { fate: 'cleared' },
  'OrchestrationRun.actorId': { fate: 'cleared' },
  'UsageEvent.actorId': { fate: 'cleared' },
  'UsageEvent.actorPublicId': {
    fate: 'kept',
    why: 'a metered event keeps whom it served for billing',
  },
  'QuotaUnitReport.actorPublicId': {
    fate: 'kept',
    why: 'a reported unit stays counted in its window; the id names no actor once deleted',
  },
  'ExceptionItem.actorId': {
    fate: 'kept',
    why: 'an operator failure record; the id names no actor once deleted',
  },
} as const satisfies Record<string, ActorReference>;
