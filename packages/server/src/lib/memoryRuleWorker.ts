/**
 * What runs a memory rule's queued steps (`memoryRuleQueue.ts`). The handler
 * marks the item's effect before it is called, so an interruption never calls
 * it again; its answer is stored before a fact is written, and each fact
 * commits with the item's own record that it was.
 */
import createDebug from 'debug';

import { causationChainOf, runWithCausationChain } from './eventCausation';
import { recordDroppedEvent } from './eventDrops';
import {
  emptySummary,
  recordRuleOutcome,
  type RuleRunSummary,
} from './generationExtraction';
import { loggableError } from './loggableError';
import type { MemoryWriteAction } from './memories';
import {
  type FactWriter,
  factWriterOf,
  loadTurn,
  proposeFacts,
  readTranscript,
  type TurnRow,
} from './memoryRuleFiring';
import type { MemoryFact } from './memoryRuleHandlers';
import {
  answerPayload,
  keptPayload,
  leaveAnswer,
  memoryRuleRuns,
  storedReplyOf,
} from './memoryRuleQueue';
import { findMemoryRuleRow, type MemoryRuleRow } from './memoryRules';
import { isPlainObject } from './plainObject';
import {
  type QueueItem,
  registerQueue,
  saveProgress,
  startEffect,
} from './queue';
import { openValue } from './queuedSecrets';
import { isStandingRefusal } from './standingRefusal';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:memoryRules');

const MAX_RETRY_DELAY_MS = 60_000;
/** Rules a process runs at once, within its database pool. */
const CONCURRENCY = 5;

type Firing = { rule: MemoryRuleRow; turn: TurnRow };

/** The rule and the turn an item names; null once either is deleted. */
const loadFiring = async (item: QueueItem): Promise<Firing | null> => {
  const { generation_id: generationId, rule_id: ruleId } = item.payload;
  const [rule, turn] = await Promise.all([
    findMemoryRuleRow({ id: String(ruleId) }),
    loadTurn({ generationPublicId: String(generationId) }),
  ]);
  return rule && turn && { rule, turn };
};

const runHandler = async (item: QueueItem): Promise<void> => {
  const firing = await loadFiring(item);
  if (!firing?.rule.enabled) return;
  const transcript = await readTranscript({
    turn: firing.turn,
    reply: storedReplyOf(item.payload),
  });
  // The reply goes with the start: nothing reads it again.
  await startEffect({
    queue: memoryRuleRuns,
    item,
    payload: keptPayload(item.payload),
  });
  const event = String(item.payload.event);
  const facts = await proposeFacts({ ...firing, event, transcript });
  await leaveAnswer({ item, facts, summary: emptySummary(facts.length) });
};

const isFact = (value: unknown): value is MemoryFact => {
  return isPlainObject(value) && typeof value.content === 'string';
};

const factsOf = (item: QueueItem): MemoryFact[] => {
  const facts = openValue(item.payload.facts);
  if (!Array.isArray(facts) || !facts.every(isFact)) {
    throw new Error(`Item '${item.publicId}' holds no answer it can read.`);
  }
  return facts;
};

/** The counts an item holds: none before its answer is stored. */
const summaryOf = (item: QueueItem): RuleRunSummary => {
  const { summary } = item.payload;
  const counts = isPlainObject(summary) ? summary : {};
  return {
    candidates: Number(counts.candidates ?? 0),
    created: Number(counts.created ?? 0),
    superseded: Number(counts.superseded ?? 0),
    skipped: Number(counts.skipped ?? 0),
  };
};

/**
 * Writes the answer's first fact, and takes it off the item with it. One the
 * store refuses for a reason that stands is left out, as the counts show; any
 * other failure is thrown, for the next attempt to go on from this fact.
 */
const writeNextFact = async (args: {
  item: QueueItem;
  facts: MemoryFact[];
  write: FactWriter;
}): Promise<void> => {
  const { item, write } = args;
  const [fact, ...facts] = args.facts;
  const payloadAfter = (action: MemoryWriteAction | null) => {
    const summary = summaryOf(item);
    if (action) summary[action] += 1;
    return answerPayload({ payload: item.payload, facts, summary });
  };
  let after = payloadAfter(null);
  const lost = () => {
    return new Error(`Item '${item.publicId}' was taken from this worker.`);
  };
  try {
    await write({
      fact,
      commitWith: async ({ action, transaction }) => {
        after = payloadAfter(action);
        if (await saveProgress({ item, payload: after, transaction })) return;
        throw lost();
      },
    });
  } catch (error) {
    if (!isStandingRefusal(error)) throw error;
    log(
      'writeNextFact: item=%s refused %o',
      item.publicId,
      loggableError(error)
    );
    after = payloadAfter(null);
    if (!(await saveProgress({ item, payload: after }))) throw lost();
  }
  // What a failure of this attempt states is read off the item it holds.
  item.payload = after;
};

const writeFacts = async (item: QueueItem): Promise<void> => {
  const firing = await loadFiring(item);
  if (!firing) return;
  const write = await factWriterOf(firing);
  for (let facts = factsOf(item); facts.length > 0; facts = factsOf(item)) {
    await writeNextFact({ item, facts, write });
  }
  // A message's rules are read in the assertion ledger alone.
  if (item.payload.event !== 'generations.completed') return;
  await recordRuleOutcome({
    generationPublicId: firing.turn.publicId,
    rulePublicId: firing.rule.publicId,
    outcome: summaryOf(item),
  });
};

const STEPS = { handler: runHandler, facts: writeFacts } satisfies Record<
  string,
  (item: QueueItem) => Promise<void>
>;

const isStep = (step: unknown): step is keyof typeof STEPS => {
  return typeof step === 'string' && Object.hasOwn(STEPS, step);
};

const run = async ({ item }: { item: QueueItem }): Promise<void> => {
  const { step } = item.payload;
  if (!isStep(step)) throw new Error('A memory rule run names no known step.');
  log('run: item=%s step=%s', item.publicId, step);
  await runWithCausationChain({
    chain: causationChainOf(item.payload),
    fn: () => {
      return STEPS[step](item);
    },
  });
};

const INTERRUPTED = 'MEMORY_RULE_INTERRUPTED';

const statedError = (args: {
  item: QueueItem;
  error: StoredError;
}): StoredError => {
  const { error, item } = args;
  if (item.effectStarted) {
    return {
      code: INTERRUPTED,
      message:
        "The rule's handler was called, and its answer was lost before it was recorded. It was not called again.",
    };
  }
  if (error.code !== 'INTERRUPTED') return error;
  return {
    code: INTERRUPTED,
    message: 'The worker running the rule stopped at every attempt.',
  };
};

/** States the failure beside the counts of the turn's other rules. */
const giveUp = async (args: {
  item: QueueItem;
  error: StoredError;
}): Promise<void> => {
  const { item } = args;
  const error = statedError(args);
  const generationPublicId = String(item.payload.generation_id);
  await recordRuleOutcome({
    generationPublicId,
    rulePublicId: String(item.payload.rule_id),
    outcome: { ...summaryOf(item), error },
  });
  recordDroppedEvent({
    stage: 'memory_rule_dispatch',
    type: String(item.payload.event),
    resourceId: generationPublicId,
    error,
  });
};

registerQueue({
  queue: memoryRuleRuns,
  handle: run,
  onFailed: giveUp,
  failedPayload: keptPayload,
  retryDelayMs: ({ failures }) => {
    return Math.min(1000 * 2 ** failures, MAX_RETRY_DELAY_MS);
  },
  worker: {
    batch: () => {
      return CONCURRENCY;
    },
    concurrency: () => {
      return CONCURRENCY;
    },
    intervalMs: 2000,
    intervalEnv: 'EVENT_WORKER_INTERVAL_MS',
    disabledEnv: 'EVENT_WORKER_DISABLED',
  },
});
