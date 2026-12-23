/**
 * What runs the session turn queue (`sessionTurnQueue.ts`). A turn marks its
 * effect started once its generation is recorded, and a settled approval before
 * its call runs: interrupted before that, each starts again; after it, neither
 * is repeated, and the generation or the agent's next turn states it.
 */
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { workCaller } from '../middleware/auth';
import { fireAgentContinuation } from './agentContinuation';
import {
  type ContinuedWork,
  recordChainExpiry,
  reportsExpiryToAgent,
  resolveContinuationAuthority,
} from './agentDecisionContinuation';
import { settledQuestionMessage } from './agentQuestionContinuation';
import { resumeHeldCall } from './agentToolApprovalContinuation';
import { decisionOutputOf, heldApprovalOf } from './decisionApprovals';
import { chainSettlementOf } from './decisionChain';
import { advanceHeldCall } from './decisionHeldWork';
import { type DecisionRow, decisions } from './decisionRecord';
import { runWithCausationChain } from './eventCausation';
import { wasHandedOn } from './guardrailDecisionChain';
import { loggableError } from './loggableError';
import {
  type QueueItem,
  registerQueue,
  startEffect as startItemEffect,
} from './queue';
import { openToolContext, openValue } from './queuedSecrets';
import { generateSessionResponse } from './sessionOperations';
import {
  causationChainOf,
  keptPayload,
  leaveContinuationTurn,
  sessionTurns,
  toolCallOf,
} from './sessionTurnQueue';
import type { StoredError } from './storedError';
import { parseWorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:sessions');

const MAX_RETRY_DELAY_MS = 60_000;

const textOrNull = (value: unknown): string | null => {
  return typeof value === 'string' ? value : null;
};

/** Refusals of a state that passes, beside a limit or a service that is down. */
const PASSING_CODES: ReadonlySet<string> = new Set([
  'GENERATION_ALREADY_IN_PROGRESS',
  'PROJECT_PAUSED',
  'CONVERSATION_POSITION_CONFLICT',
]);

const PASSING_STATUSES: ReadonlySet<number> = new Set([429, 502, 503]);

/**
 * Whether the work was refused for a reason that stands (the session closed,
 * its agent deleted): asked again it is refused again. A failure that is not a
 * refusal may pass.
 */
const isStandingRefusal = (error: unknown): boolean => {
  return (
    error instanceof DomainError &&
    !PASSING_CODES.has(error.code) &&
    !PASSING_STATUSES.has(error.httpStatus)
  );
};

/**
 * Runs a turn, marking the item once its generation is recorded: from then on
 * a failure is the generation's, which states it.
 */
const runTurn = async (args: {
  item: QueueItem;
  run: (onRecorded: () => Promise<void>) => Promise<unknown>;
}): Promise<void> => {
  const { item } = args;
  let recorded = false;
  try {
    await args.run(async () => {
      await startItemEffect({
        queue: sessionTurns,
        item,
        payload: keptPayload(item.payload),
      });
      recorded = true;
    });
  } catch (error) {
    if (!recorded) throw error;
    log('runTurn: item=%s ended %o', item.publicId, loggableError(error));
  }
};

const runDelayedTurn = async (item: QueueItem): Promise<void> => {
  const { payload } = item;
  const authority = parseWorkAuthority(openValue(payload.authority));
  const sessionId = String(payload.session_id);
  await runTurn({
    item,
    run: async (onRecorded) => {
      const caller = await workCaller({
        db,
        authority,
        work: `The delayed turn of session '${sessionId}'`,
      });
      return generateSessionResponse({
        agentId: Number(payload.agent_id),
        sessionId,
        actorId: textOrNull(payload.actor_id) ?? undefined,
        toolContext: openToolContext(payload),
        connectionNotice:
          typeof payload.connection_notice === 'boolean'
            ? payload.connection_notice
            : undefined,
        authority,
        authUser: {
          ...caller,
          actor: authority?.actor,
          fromGeneration: textOrNull(payload.from_generation),
          toolCall: toolCallOf(payload),
        },
        onRecorded,
      });
    },
  });
};

const settledDecisionOf = (item: QueueItem): Promise<DecisionRow | null> => {
  return decisions.findByPublicId({ id: String(item.payload.decision_id) });
};

const workOf = (row: DecisionRow): ContinuedWork => {
  return {
    id: row.publicId,
    generationId: row.sourceId,
    agentId: row.sourceAgentId,
  };
};

/** What the agent is told, after an approved call has run; null for nothing. */
const messageOf = async (args: {
  row: DecisionRow;
  item: QueueItem;
}): Promise<string | null> => {
  const { row, item } = args;
  const held = heldApprovalOf(row);
  if (!held) return settledQuestionMessage(row);
  return resumeHeldCall({
    item: held,
    decision: decisionOutputOf(row),
    toolContext: openToolContext(item.payload),
    startEffect: () => {
      return startItemEffect({ queue: sessionTurns, item });
    },
  });
};

/**
 * An expiry means nobody was at the wheel: unless the agent asks for it, there
 * is nobody to report to, and a turn would only compound a runaway chain.
 */
const endsChain = async (row: DecisionRow): Promise<boolean> => {
  if (row.status !== 'expired') return false;
  return !(await reportsExpiryToAgent({
    item: workOf(row),
    projectInternalId: row.projectId,
  }));
};

const runSettledDecision = async (item: QueueItem): Promise<void> => {
  const row = await settledDecisionOf(item);
  if (!row) return;
  if (chainSettlementOf(row) === 'advance') {
    // The steps left may ask a machine, whose answer is billed.
    await startItemEffect({ queue: sessionTurns, item });
    await advanceHeldCall({ row });
    return;
  }
  if (await endsChain(row)) {
    log('runSettledDecision: expiry is terminal id=%s', row.publicId);
    await recordChainExpiry(workOf(row));
    return;
  }
  const message = await messageOf({ row, item });
  if (message !== null && row.sourceAgentId) {
    await leaveContinuationTurn({ item, message });
  }
};

const runContinuationTurn = async (item: QueueItem): Promise<void> => {
  const row = await settledDecisionOf(item);
  if (!row?.sourceAgentId) return;
  const { sourceAgentId: agentPublicId } = row;
  await runTurn({
    item,
    run: async (onRecorded) => {
      await fireAgentContinuation({
        agentPublicId,
        projectInternalId: row.projectId,
        sessionPublicId: row.sourceSessionId,
        initiatorGenerationId: row.sourceId,
        message: String(openValue(item.payload.message)),
        messageKey: `continuation:${row.publicId}`,
        authority: await resolveContinuationAuthority({ item: workOf(row) }),
        toolContext: openToolContext(item.payload),
        onRecorded,
      });
    },
  });
};

const RUNNERS = {
  delayed_turn: runDelayedTurn,
  settled_decision: runSettledDecision,
  continuation_turn: runContinuationTurn,
} satisfies Record<string, (item: QueueItem) => Promise<void>>;

const isKind = (kind: unknown): kind is keyof typeof RUNNERS => {
  return typeof kind === 'string' && Object.hasOwn(RUNNERS, kind);
};

const run = async ({ item }: { item: QueueItem }): Promise<void> => {
  const { kind } = item.payload;
  if (!isKind(kind)) throw new Error('A queued turn names no known kind.');
  log('run: item=%s kind=%s', item.publicId, kind);
  await runWithCausationChain({
    chain: causationChainOf(item.payload),
    fn: () => {
      return RUNNERS[kind](item);
    },
  });
};

/** Tells the agent the work its decision held ended without a result. */
const interruptedMessage = (args: {
  row: DecisionRow;
  item: QueueItem;
  error: StoredError;
}): string => {
  const { row, item, error } = args;
  const outcome = item.effectStarted
    ? 'The work it allowed was started and then interrupted before its result was recorded: it may or may not have taken effect, and it was not run again. Do not silently retry; report it.'
    : `The work it allowed could not be started, so nothing was executed. Error: ${JSON.stringify({ code: error.code, message: error.message })}.`;
  return `Decision ${row.publicId} settled. ${outcome}`;
};

/** A turn past its start is stated by its generation; one before it, here. */
const giveUp = async (args: {
  item: QueueItem;
  error: StoredError;
}): Promise<void> => {
  const { item, error } = args;
  log('giveUp: item=%s code=%s', item.publicId, error.code);
  if (item.payload.kind !== 'settled_decision') return;
  const row = await settledDecisionOf(item);
  if (!row?.sourceAgentId) return;
  if (chainSettlementOf(row) === 'advance' && (await wasHandedOn(row))) return;
  await leaveContinuationTurn({
    item,
    message: interruptedMessage({ row, item, error }),
  });
};

registerQueue({
  queue: sessionTurns,
  handle: run,
  onFailed: giveUp,
  failedPayload: keptPayload,
  isFinal: isStandingRefusal,
  retryDelayMs: ({ failures }) => {
    return Math.min(1000 * 2 ** failures, MAX_RETRY_DELAY_MS);
  },
  worker: {
    batch: () => {
      return 20;
    },
    // Short, so a delayed turn starts soon after its delay.
    intervalMs: 1000,
    intervalEnv: 'SESSION_TURN_WORKER_INTERVAL_MS',
    disabledEnv: 'SESSION_TURN_WORKER_DISABLED',
  },
});
