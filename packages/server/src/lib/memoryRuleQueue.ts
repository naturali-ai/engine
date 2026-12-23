/**
 * One memory rule's run over one turn, as an item of the internal queue
 * (`lib/queue`). It is two items in turn: the `handler` step calls the rule's
 * handler, once, and ends by leaving the `facts` step, which holds the answer
 * and writes it. `memoryRuleWorker.ts` runs both.
 *
 * What an item holds of the turn's content is sealed, and gone once the item
 * is done, fails, or the generation's content is purged.
 */
import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { currentCausationChain } from './eventCausation';
import type { RuleRunSummary } from './generationExtraction';
import type { MemoryFact } from './memoryRuleHandlers';
import { conversationThread } from './memoryRuleThreads';
import {
  completeItem,
  discardItems,
  enqueueMany,
  kickQueue,
  type Queue,
  type QueueItem,
} from './queue';
import { openValue, sealValue } from './queuedSecrets';
import { ZERO_RETENTION_PRINCIPAL } from './traceContentPolicy';

const log = createDebug('naturali-engine:memoryRules');

export const memoryRuleRuns = {
  name: 'memory_rule_runs',
  attempts: 10,
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return 60_000;
  },
} satisfies Queue;

/** What names the run, and nothing of the turn's content. */
const KEPT_FIELDS = ['step', 'event', 'generation_id', 'rule_id'];

export const keptPayload = (
  payload: Record<string, unknown>
): Record<string, unknown> => {
  return Object.fromEntries(
    Object.entries(payload).filter(([key]) => {
      return KEPT_FIELDS.includes(key);
    })
  );
};

type GenerationRow = InstanceType<(typeof db)['Generation']> & {
  conversation?: InstanceType<(typeof db)['Conversation']> | null;
};

/** Whether the content was erased, as opposed to never stored. */
export const isPurged = (generation: GenerationRow): boolean => {
  return (
    generation.contentRedactedAt !== null &&
    generation.contentRedactedByPrincipalId !==
      ZERO_RETENTION_PRINCIPAL.principalId
  );
};

const groupOf = (generationDbId: number): string => {
  return `${generationDbId}`;
};

/** Facts compare within one store and owner, so only those runs wait. */
const threadOf = (args: {
  generation: GenerationRow;
  memoryStoreId: number;
}): string => {
  const { conversation, id } = args.generation;
  const owner = conversation
    ? conversationThread(conversation)
    : `generation:${id}`;
  return `store:${args.memoryStoreId}:${owner}`;
};

/**
 * Ends `item` by leaving `next` in its place, both or neither. A purge takes
 * the generation's row first, so it either precedes this, which then leaves
 * nothing, or finds what this left.
 */
const replaceWith = async (args: {
  item: QueueItem;
  generationPublicId: string;
  next: Array<{
    payload: Record<string, unknown>;
    group: string;
    thread?: string;
  }>;
}): Promise<void> => {
  await db.sequelize.transaction(async (transaction) => {
    const generation = await db.Generation.findOne({
      where: { publicId: args.generationPublicId },
      lock: transaction.LOCK.NO_KEY_UPDATE,
      transaction,
    });
    if (!(await completeItem({ item: args.item, transaction }))) return;
    if (!generation || isPurged(generation)) return;
    await enqueueMany({ queue: memoryRuleRuns, items: args.next, transaction });
  });
  kickQueue({ queue: memoryRuleRuns });
};

/** The turn's reply: its text, or the message document that holds it. */
export type TurnReply = { text: string } | { documentId: string };

/** The reply a `handler` step reads. */
export const storedReplyOf = (payload: Record<string, unknown>): TurnReply => {
  return payload.reply === undefined
    ? { documentId: String(payload.document_id) }
    : { text: String(openValue(payload.reply)) };
};

/** Ends the event's item by leaving one run per rule it matches. */
export const leaveRuleRuns = async (args: {
  item: QueueItem;
  event: string;
  generation: GenerationRow;
  rules: ReadonlyArray<{ publicId: string; memoryStoreId: number }>;
  reply: TurnReply;
}): Promise<void> => {
  const { event, generation, item, reply, rules } = args;
  log(
    'leaveRuleRuns: generation=%s rules=%d',
    generation.publicId,
    rules.length
  );
  await replaceWith({
    item,
    generationPublicId: generation.publicId,
    next: rules.map((rule) => {
      return {
        group: groupOf(generation.id as number),
        thread: threadOf({ generation, memoryStoreId: rule.memoryStoreId }),
        payload: {
          step: 'handler',
          event,
          generation_id: generation.publicId,
          rule_id: rule.publicId,
          causation_chain: currentCausationChain(),
          ...('text' in reply
            ? { reply: sealValue(reply.text) }
            : { document_id: reply.documentId }),
        },
      };
    }),
  });
};

/** What the `facts` step holds: the facts still to write, and the counts so far. */
export const answerPayload = (args: {
  payload: Record<string, unknown>;
  facts: MemoryFact[];
  summary: RuleRunSummary;
}): Record<string, unknown> => {
  return {
    ...keptPayload(args.payload),
    step: 'facts',
    causation_chain: args.payload.causation_chain,
    facts: sealValue(args.facts),
    summary: args.summary,
  };
};

/** Ends the handler's item by leaving its answer to be written. */
export const leaveAnswer = async (args: {
  item: QueueItem;
  facts: MemoryFact[];
  summary: RuleRunSummary;
}): Promise<void> => {
  const { facts, item, summary } = args;
  log('leaveAnswer: item=%s facts=%d', item.publicId, facts.length);
  await replaceWith({
    item,
    generationPublicId: String(item.payload.generation_id),
    next: [
      {
        group: item.group ?? '',
        thread: item.thread ?? undefined,
        payload: answerPayload({ payload: item.payload, facts, summary }),
      },
    ],
  });
};

/** Drops the runs over generations whose content or project is erased. */
export const discardRuleRuns = async (args: {
  generationDbIds: number[];
  transaction: Transaction;
}): Promise<void> => {
  if (args.generationDbIds.length === 0) return;
  await discardItems({
    queue: memoryRuleRuns,
    groups: args.generationDbIds.map(groupOf),
    transaction: args.transaction,
  });
};
