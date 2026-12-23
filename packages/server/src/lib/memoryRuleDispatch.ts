import type { MemoryRuleEvent } from '@naturali/engine-postgresdb';
import createDebug from 'debug';

import type { NaturaliEngineEvent } from './eventBus';
import { recordDroppedEvent } from './eventDrops';
import { eventQueueOf, handleEvents } from './eventOutbox';
import { emptySummary, type RuleRunSummary } from './generationExtraction';
import { loggableError } from './loggableError';
import {
  factWriterOf,
  loadTurn,
  proposeFacts,
  readTranscript,
  type TurnRow,
} from './memoryRuleFiring';
import { MEMORY_RULE_GENERATION_SOURCE } from './memoryRuleHandlers';
import { isPurged, leaveRuleRuns, type TurnReply } from './memoryRuleQueue';
import {
  findHandlerAgentIds,
  findMemoryRulesForEvent,
  type MemoryRuleRow,
} from './memoryRules';
import { type QueueItem, startEffect } from './queue';
import { resolveAgentTraceContentMode } from './traceContentPolicy';

const log = createDebug('naturali-engine:memoryRules');

/**
 * The generation a firing reads. `generations.completed` names it
 * directly; `conversation_messages.generated` names the message and carries the
 * generation's id in its payload.
 */
const resolveGenerationPublicId = (
  event: NaturaliEngineEvent
): string | undefined => {
  if (event.type === 'generations.completed') return event.resourceId;
  // `data` is the envelope's own `Record<string, unknown>`, so only the value
  // needs narrowing, not the bag.
  const generationId = event.data.generation_id;
  return typeof generationId === 'string' ? generationId : undefined;
};

/**
 * Where the turn's reply is read. It is not a column on the generation: the
 * text lives in the trace for a bare turn and in the message document for a
 * conversation one, so each event supplies it from what it already has.
 */
const replyOf = (event: NaturaliEngineEvent): TurnReply => {
  if (event.type !== 'generations.completed') {
    return { documentId: event.resourceId };
  }
  if (event.assistantContent !== undefined) {
    return { text: event.assistantContent };
  }
  // Withheld from storage, so only the process that ran the turn had it.
  throw new Error('The reply of a zero-retention turn is gone.');
};

/**
 * Whether this generation may feed a rule at all.
 *
 * Two independent guards, because a handler agent can reach the bus two ways:
 * the generation this module started carries the marker `source`, and a
 * generation started by any other path — a direct API call to the same agent,
 * an orchestration node — is caught by the agent itself being a handler
 * somewhere in the project. Without the second, "test the handler by hand" is
 * an infinite mill.
 */
const isRuleDriven = async (turn: TurnRow): Promise<boolean> => {
  if (turn.source === MEMORY_RULE_GENERATION_SOURCE) return true;
  const handlerAgentIds = await findHandlerAgentIds({
    projectId: turn.projectId,
  });
  return turn.agentId !== null && handlerAgentIds.includes(turn.agentId);
};

type MatchedTurn = { turn: TurnRow; rules: MemoryRuleRow[] };

/** The turn an event completes and the rules it matches; null for none. */
const matchTurn = async (
  event: NaturaliEngineEvent
): Promise<MatchedTurn | null> => {
  const generationPublicId = resolveGenerationPublicId(event);
  if (!generationPublicId) return null;

  const turn = await loadTurn({ generationPublicId });
  if (!turn) {
    log('matchTurn: generation not found id=%s', generationPublicId);
    return null;
  }

  const rules = await findMemoryRulesForEvent({
    on: event.type as MemoryRuleEvent,
    projectId: turn.projectId,
    agentPublicId: turn.agent.publicId,
  });
  // Before the guard, so a project with no rules — every project, until one is
  // written — pays one query for this event rather than two.
  if (rules.length === 0) return null;

  if (await isRuleDriven(turn)) {
    log('matchTurn: rule-driven generation id=%s', generationPublicId);
    return null;
  }
  return { turn, rules };
};

/**
 * Whether the turn's rules ran already: the previous release runs an event's
 * rules inside its item and records their counts before the item ends, so one
 * it was stopped between holds an item to end, not to run.
 */
const ranBefore = ({ rules, turn }: MatchedTurn): boolean => {
  return rules.some((rule) => {
    return Object.hasOwn(turn.extraction ?? {}, rule.publicId);
  });
};

const storesNoContent = async (turn: TurnRow): Promise<boolean> => {
  const mode = await resolveAgentTraceContentMode({
    agentDbId: turn.agentId,
    projectDbId: turn.projectId,
  });
  return mode === 'none' || turn.contentRedactedAt !== null;
};

const writeFromMemory = async (args: {
  rule: MemoryRuleRow;
  turn: TurnRow;
  event: string;
  transcript: string;
}): Promise<RuleRunSummary> => {
  const { rule } = args;
  const facts = await proposeFacts(args);
  const summary = emptySummary(facts.length);
  const write = await factWriterOf(args);
  for (const fact of facts) {
    try {
      summary[await write({ fact })] += 1;
    } catch (error) {
      log(
        'writeFromMemory: rule=%s write failed error=%o',
        rule.publicId,
        loggableError(error)
      );
    }
  }
  return summary;
};

/**
 * Runs the rules of a turn whose content is stored nowhere: neither its reply
 * nor a handler's answer is written, so nothing could repeat them. A failure is
 * counted, and a process that stops loses them.
 */
const runFromMemory = async (
  args: MatchedTurn & { event: NaturaliEngineEvent }
): Promise<void> => {
  const { event, rules, turn } = args;
  const transcript = await readTranscript({ turn, reply: replyOf(event) });
  for (const rule of rules) {
    try {
      const summary = await writeFromMemory({
        rule,
        turn,
        event: event.type,
        transcript,
      });
      log('runFromMemory: rule=%s %o', rule.publicId, summary);
    } catch (error) {
      recordDroppedEvent({
        stage: 'memory_rule_dispatch',
        type: event.type,
        resourceId: event.resourceId,
        error,
      });
    }
  }
};

/**
 * Hands every memory rule a completed turn matches a run of its own
 * (`memoryRuleQueue.ts`), in place of the event's item. An item whose turn may
 * store no content runs them itself, once.
 */
const dispatchMemoryRules = async (
  event: NaturaliEngineEvent,
  item: QueueItem | null
): Promise<void> => {
  const matched = await matchTurn(event);
  if (!matched) return;
  if (item === null) {
    await runFromMemory({ ...matched, event });
    return;
  }
  // Purged since: what it said is to be read no more.
  if (isPurged(matched.turn) || ranBefore(matched)) return;
  if (await storesNoContent(matched.turn)) {
    await startEffect({ queue: eventQueueOf('memory_rules'), item });
    await runFromMemory({ ...matched, event });
    return;
  }
  await leaveRuleRuns({
    item,
    event: event.type,
    generation: matched.turn,
    rules: matched.rules,
    reply: replyOf(event),
  });
};

/**
 * Subscribes the memory module to the platform's events, the way the ingestion
 * pipeline dispatches an `IngestionRule`. The outbox hands it only
 * `MEMORY_RULE_EVENTS`.
 *
 * Not through `Trigger`: what a rule does with a turn is the store's policy,
 * with its own handler contract, not a target to start.
 */
handleEvents({ subscriber: 'memory_rules', handle: dispatchMemoryRules });
