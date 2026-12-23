/**
 * What running a rule over a turn is made of, whether its steps are queued
 * (`memoryRuleWorker.ts`) or run from memory (`memoryRuleDispatch.ts`).
 */
import { db } from '../db';
import { readGeneratedMessageContent } from './conversationMessages';
import { conversationProvenanceTags } from './conversationSystemTags';
import type { Transaction } from './dbTransaction';
import { generationPrincipal } from './embeddingAdmission';
import { readGenerationInputMessages } from './generationInput';
import {
  assertMemoryStorageQuota,
  type MemoryWriteAction,
  writeMemory,
} from './memories';
import { buildTranscript, type ExtractionMessage } from './memoryExtraction';
import {
  type HandlerTurn,
  type MemoryFact,
  runRuleHandler,
} from './memoryRuleHandlers';
import type { TurnReply } from './memoryRuleQueue';
import type { MemoryRuleRow } from './memoryRules';
import { isPlainObject } from './plainObject';
import { parseWorkAuthority } from './workAuthority';

/** A finished turn, its agent and conversation loaded. */
export type TurnRow = InstanceType<typeof db.Generation> & {
  agent: InstanceType<typeof db.Agent>;
  conversation?: InstanceType<typeof db.Conversation> | null;
};

const hasAgent = (
  generation: InstanceType<typeof db.Generation> | null
): generation is TurnRow => {
  return Boolean(generation?.agent);
};

/** The turn, or null once it or its agent is gone. */
export const loadTurn = async (args: {
  generationPublicId: string;
}): Promise<TurnRow | null> => {
  const generation = await db.Generation.findOne({
    where: { publicId: args.generationPublicId },
    include: [
      { model: db.Agent, as: 'agent' },
      { model: db.Conversation, as: 'conversation' },
    ],
  });
  return hasAgent(generation) ? generation : null;
};

const readReply = async (reply: TurnReply): Promise<string> => {
  if ('text' in reply) return reply.text;
  const content = await readGeneratedMessageContent({
    documentPublicId: reply.documentId,
  });
  return content ?? '';
};

const isMessage = (value: unknown): value is ExtractionMessage => {
  return isPlainObject(value) && typeof value.role === 'string';
};

/** Both sides of the turn: what it was asked and what it replied. */
export const readTranscript = async (args: {
  turn: TurnRow;
  reply: TurnReply;
}): Promise<string> => {
  const messages = await readGenerationInputMessages(args.turn);
  return buildTranscript({
    messages: (messages ?? []).filter(isMessage),
    assistantContent: await readReply(args.reply),
  });
};

const handlerFor = (
  rule: MemoryRuleRow
): Parameters<typeof runRuleHandler>[0]['handler'] => {
  if (rule.agent) {
    return { kind: 'agent', agentId: rule.agent.publicId };
  }
  if (rule.tool) {
    return {
      kind: 'tool',
      toolId: rule.tool.publicId,
      action: rule.action,
      presetParameters: rule.presetParameters,
    };
  }
  return {
    kind: 'extractor',
    prompt: rule.prompt,
    aiProviderId: rule.aiProvider?.publicId,
    model: rule.model ?? undefined,
  };
};

/** Calls the rule's handler, which may bill a model, for the facts it proposes. */
export const proposeFacts = async (args: {
  rule: MemoryRuleRow;
  turn: TurnRow;
  event: string;
  transcript: string;
}): Promise<MemoryFact[]> => {
  const { event, rule, transcript, turn } = args;
  const read: HandlerTurn = {
    event,
    ruleId: rule.publicId,
    agentPublicId: turn.agent.publicId,
    generationPublicId: turn.publicId,
    conversationPublicId: turn.conversation?.publicId,
    transcript,
    projectId: turn.projectId,
  };
  return runRuleHandler({ handler: handlerFor(rule), turn: read });
};

export type FactWriter = (args: {
  fact: MemoryFact;
  /** Commits with the fact. */
  commitWith?: (written: {
    action: MemoryWriteAction;
    transaction: Transaction;
  }) => Promise<void>;
}) => Promise<MemoryWriteAction>;

/**
 * Puts each proposed fact through the one write funnel. A handler can propose
 * garbage and cannot corrupt the store: the thresholds, the storage quota and
 * the assertion row are the server's, not the handler's.
 */
export const factWriterOf = async (args: {
  rule: MemoryRuleRow;
  turn: TurnRow;
}): Promise<FactWriter> => {
  const { rule, turn } = args;
  const { memoryStoreId } = rule;
  const generationId = turn.publicId;
  const conversationPublicId = turn.conversation?.publicId;
  // Stamped once for the firing, not per fact: a fact learned in an actor's
  // conversation answers to the same `actor` system tag its raw turns do,
  // so one request returns both.
  const systemTags = await conversationProvenanceTags({ conversationPublicId });
  const embedAs = await generationPrincipal({ generationId });
  // Whom the turn's starter acted for, read off its stored authority.
  const actsFor = parseWorkAuthority(turn.authority)?.actsFor ?? null;

  return async ({ fact, commitWith }) => {
    await assertMemoryStorageQuota({ memoryStoreId, content: fact.content });
    const { action } = await writeMemory({
      memoryStoreId,
      // The conversation's owner, whose memory each fact is; null for none.
      actorId: turn.conversation?.actorId ?? null,
      content: fact.content,
      tags: fact.tags,
      systemTags,
      sourceConversationPublicId: conversationPublicId,
      // No thresholds: the rule door always uses the store's effective pair.
      assertion: {
        mechanism: 'rule',
        ruleId: rule.id as number,
        generationId,
        // The source agent is the asserter, as on the tool door: the rule
        // decides what the corpus accepts, the agent is whose turn said it.
        principalType: 'agent',
        principalId: turn.agent.publicId,
        actsFor,
      },
      embedAs,
      commitWith,
    });
    return action;
  };
};
