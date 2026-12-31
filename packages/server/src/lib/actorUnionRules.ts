import type { ACTOR_REFERENCES } from './actorReferences';

/**
 * What joining an actor into another (`lib/actorUnion.ts`) does to every place
 * that names one, stated for each shape: `chat`, a contact joining the
 * person's account, and `accounts`, two accounts of one person.
 * `tests/harness/actorUnionRules.test.mjs` fails on a place missing here.
 */

export type UnionShape = 'chat' | 'accounts';

/** A step of `lib/actorUnionMoves.ts`, for a column more than a rewrite moves. */
export type UnionStep =
  | 'cases'
  | 'addresses'
  | 'detachedAddresses'
  | 'groupMembers'
  | 'oauthConnections'
  | 'signInCodes'
  | 'channelLinks'
  | 'unlinkQuestions'
  | 'actorTokens'
  | 'subscriptions';

export type UnionRule =
  /** The row becomes the staying actor's: its column names that actor. */
  | { does: 'moves' }
  /** The row moves by a step that also settles what both actors hold. */
  | { does: 'moves'; by: UnionStep }
  /** Deleted, or revoked and deleted, by the union's queue item. */
  | { does: 'erased' }
  /** Deleted, or made of no use, in the union's transaction. */
  | { does: 'ended'; by: UnionStep }
  /** The union is refused while a row names either actor so. */
  | { does: 'refused'; why: string }
  /** Keeps the id it has. */
  | { does: 'kept'; why: string };

type RulePerShape = Record<UnionShape, UnionRule>;

const both = (rule: UnionRule): RulePerShape => {
  return { chat: rule, accounts: rule };
};

/** Every model column of `ACTOR_REFERENCES`. */
export const ACTOR_UNION_RULES: Record<
  keyof typeof ACTOR_REFERENCES,
  RulePerShape
> = {
  'Actor.mergedIntoId': both({ does: 'moves' }),
  // An owned actor is refused (`owned_actor`), so what moves stays one level.
  'Actor.ownerId': both({ does: 'moves' }),
  'PlaybookCase.actorId': both({ does: 'moves', by: 'cases' }),
  'Session.actorId': { chat: { does: 'erased' }, accounts: { does: 'moves' } },
  'Conversation.actorId': {
    chat: { does: 'erased' },
    accounts: { does: 'moves' },
  },
  'ConversationMessage.actorId': {
    chat: { does: 'erased' },
    accounts: { does: 'moves' },
  },
  'Memory.actorId': both({ does: 'moves' }),
  'OauthConnection.actorId': {
    chat: { does: 'erased' },
    accounts: { does: 'moves', by: 'oauthConnections' },
  },
  'Address.actorId': {
    chat: { does: 'moves', by: 'detachedAddresses' },
    accounts: { does: 'moves', by: 'addresses' },
  },
  'ChannelConversation.actorId': both({
    does: 'refused',
    why: 'an actor minted for a conversation of several people is no one person',
  }),
  'ActorToken.actorId': both({ does: 'moves', by: 'actorTokens' }),
  'ActorIdentity.actorId': both({ does: 'moves' }),
  'OauthSignInCode.actorId': both({ does: 'ended', by: 'signInCodes' }),
  'ActorChannelLink.actorId': both({ does: 'ended', by: 'channelLinks' }),
  'ChannelUnlinkQuestion.actorId': both({
    does: 'ended',
    by: 'unlinkQuestions',
  }),
  'ActorGroupMember.actorId': both({ does: 'moves', by: 'groupMembers' }),
  'ActorGroupMember.actorPublicId': both({ does: 'moves', by: 'groupMembers' }),
  'Subscription.actorId': both({ does: 'moves', by: 'subscriptions' }),
  'Document.pendingActorId': both({ does: 'moves' }),
  'Generation.startedByActorId': both({
    does: 'kept',
    why: 'a record of who started it; its payer is resolved when it is read (`subjectOfRows`)',
  }),
  'OrchestrationRun.actorId': both({ does: 'moves' }),
  'UsageEvent.actorId': both({
    does: 'kept',
    why: "what was spent stays on who spent it, so no past use counts against the staying actor's quota",
  }),
  'UsageEvent.actorPublicId': both({
    does: 'kept',
    why: "what was spent stays on who spent it, so no past use counts against the staying actor's quota",
  }),
  'QuotaUnitReport.actorPublicId': both({
    does: 'kept',
    why: "what was reported stays on who it was reported for, so no past unit counts against the staying actor's quota; what is held now is counted on both ids (`lib/quotaUnitCount.ts`)",
  }),
  'ExceptionItem.actorId': both({
    does: 'kept',
    why: 'a record of a failure',
  }),
};

/** How a place that names an actor by no column of its own is treated. */
export type IndirectRule =
  /** Rewritten to the staying actor's id, by a step or a statement of its own. */
  | { does: 'rewritten'; by: UnionStep }
  | { does: 'rewritten'; shapes: readonly UnionShape[] }
  /** Not written; whoever reads it reads the actor its id names now. */
  | { does: 'resolved'; by: string }
  /** Refused while it names the actor that goes, or holds something of it. */
  | { does: 'refused' }
  | { does: 'kept'; why: string };

const HISTORY = 'a record of who did it, by the id they did it under';
const OPAQUE = 'the caller owns it; the id resolves when it comes back';

/**
 * The columns that name an actor inside a value, a key or a principal. Keyed
 * `Model.column`, or `*.column` for one every model spells alike.
 */
export const INDIRECT_ACTOR_REFERENCES = {
  'PlaybookCase.subject': { does: 'rewritten', by: 'cases' },
  'PlaybookCase.reusableSubject': { does: 'rewritten', by: 'cases' },
  'Memory.systemTags': { does: 'rewritten', shapes: ['chat', 'accounts'] },
  // Only what a conversation said carries it, and a chat's is erased.
  'Document.systemTags': { does: 'rewritten', shapes: ['accounts'] },
  'Quota.scopeRef': { does: 'rewritten', shapes: ['chat', 'accounts'] },
  'LedgerAccount.key': { does: 'refused' },
  'Policy.document': { does: 'refused' },
  '*.authority': { does: 'resolved', by: 'readWorkAuthority' },
  // A run's is the bag its starter was served with; the ingress of every other
  // stored bag strips the actor (`lib/toolContextCarrier.ts`).
  'OrchestrationRun.toolContext': {
    does: 'resolved',
    by: 'currentToolContext',
  },
  'Generation.pendingState': { does: 'resolved', by: 'currentToolContext' },
  'QueueItem.payload': { does: 'resolved', by: 'QUEUED_ACTOR_REFERENCES' },
  'ChannelInbound.turn': { does: 'resolved', by: 'readWorkAuthority' },
  '*PrincipalId': { does: 'kept', why: HISTORY },
  '*.onBehalfOf': { does: 'kept', why: HISTORY },
  '*.answeredBy': { does: 'kept', why: HISTORY },
  'DocumentVersion.config': { does: 'kept', why: HISTORY },
  'ActionStop.createdBy': { does: 'kept', why: HISTORY },
  'ActionStop.releasedBy': { does: 'kept', why: HISTORY },
  'LegalHold.createdBy': { does: 'kept', why: HISTORY },
  'LegalHold.releasedBy': { does: 'kept', why: HISTORY },
  'Observation.observerId': { does: 'kept', why: HISTORY },
  '*.detail': { does: 'kept', why: HISTORY },
  'PrincipalRevocation.principalId': {
    does: 'kept',
    why: 'revoking the id that goes keeps stopping the work started under it, which keeps naming it',
  },
  'Session.idempotencyCaller': {
    does: 'kept',
    why: 'a digest; a repeat under the staying actor opens a session of its own',
  },
  'Observation.observerIdentity': {
    does: 'kept',
    why: 'a chain of digests commits to it, so rewriting it would break the chain',
  },
  'ObservationStream.observerIdentity': {
    does: 'kept',
    why: 'a chain of digests commits to it, so rewriting it would break the chain',
  },
  'SupervisionRecord.principal': {
    does: 'kept',
    why: 'a chain of digests commits to it, so rewriting it would break the chain',
  },
  'SupervisionWatch.observerIdentity': {
    does: 'kept',
    why: 'derived from a configuration the caller owns',
  },
  'Task.assignee': { does: 'kept', why: OPAQUE },
  'SpendBinding.payerKey': { does: 'kept', why: OPAQUE },
  '*.toKey': { does: 'kept', why: OPAQUE },
  'Task.payload': { does: 'kept', why: OPAQUE },
  'Decision.taskPayload': { does: 'kept', why: OPAQUE },
  '*.metadata': { does: 'kept', why: OPAQUE },
  '*.input': { does: 'kept', why: OPAQUE },
  '*.state': { does: 'kept', why: OPAQUE },
} as const satisfies Record<string, IndirectRule>;

/** What an item of a queue holds of an actor, and how it is treated. */
export type QueuedRule =
  | Extract<IndirectRule, { does: 'resolved' | 'kept' }>
  /** It names rows of its own and no actor; `holds` is what it names. */
  | { does: 'none'; holds: string };

/**
 * The items waiting as their actor is joined into another, by the name of their
 * queue: whoever reads one that names an actor reads the actor it leads to.
 */
export const QUEUED_ACTOR_REFERENCES = {
  actor_unions: {
    does: 'kept',
    why: 'it names the actor that went, to end it',
  },
  background_generations: { does: 'resolved', by: 'openQueuedTurn' },
  channel_deliveries: { does: 'none', holds: 'the delivery' },
  channel_erasures: {
    does: 'kept',
    why: 'it deletes an actor minted for a dialogue, and spares one joined since',
  },
  channel_inbound: { does: 'none', holds: 'the event' },
  channel_link_notices: { does: 'resolved', by: 'findActor' },
  channel_turns: { does: 'none', holds: 'the event' },
  channel_undelivered: { does: 'none', holds: 'the provider message' },
  decision_evaluations: { does: 'resolved', by: 'openEvaluation' },
  decision_expiries: { does: 'none', holds: 'the decision' },
  document_ingestion: { does: 'resolved', by: 'toIngestionTask' },
  eval_items: { does: 'none', holds: 'the dataset item' },
  'events_*': { does: 'kept', why: 'an event as it was announced' },
  file_releases: { does: 'none', holds: 'the files and bytes of a deletion' },
  generation_settled: { does: 'none', holds: 'the generation and its reply' },
  memory_rule_runs: { does: 'none', holds: 'the generation and the rule' },
  orchestration_runs: { does: 'none', holds: 'the run' },
  playbook_executions: { does: 'none', holds: 'the execution' },
  playbook_exports: { does: 'none', holds: 'the export' },
  session_turns: { does: 'resolved', by: 'openToolContext' },
  task_deadlines: { does: 'none', holds: 'the task' },
  task_dispatches: { does: 'resolved', by: 'dispatchAuthority' },
  task_run_waits: { does: 'resolved', by: 'dispatchAuthority' },
  trigger_firings: { does: 'resolved', by: 'openToolContext' },
  webhook_deliveries: { does: 'none', holds: 'the delivery' },
} as const satisfies Record<string, QueuedRule>;
