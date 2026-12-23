/**
 * The turns no request waits for, as items of the internal queue (`lib/queue`)
 * whose thread is the session: the turn a message delay postpones, the work a
 * settled decision resumes, and the turn that continues an agent after it.
 * `sessionTurnWorker.ts` runs them.
 */
import createDebug from 'debug';

import type { AuthUser } from '../Context';
import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { currentCausationChain } from './eventCausation';
import { isPlainObject } from './plainObject';
import {
  completeItem,
  discardItems,
  enqueue,
  kickQueue,
  type Queue,
  type QueueItem,
  replaceItem,
} from './queue';
import {
  type SealedToolContext,
  sealToolContext,
  sealValue,
} from './queuedSecrets';
import { storedAuthority, type WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:sessions');

/**
 * Enough attempts, `sessionTurnWorker.ts` spacing them a minute apart, to
 * outlast the turn a busy session runs (`generationDeadlineMs`).
 */
export const sessionTurns = {
  name: 'session_turns',
  attempts: 40,
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return 60_000;
  },
} satisfies Queue;

/** What names the work, and nothing it carried. */
const KEPT_FIELDS = ['kind', 'session_id', 'decision_id'];

/** What an item keeps once its turn starts or it fails: which work it was. */
export const keptPayload = (
  payload: Record<string, unknown>
): Record<string, unknown> => {
  return Object.fromEntries(
    Object.entries(payload).filter(([key]) => {
      return KEPT_FIELDS.includes(key);
    })
  );
};

const delayedGroup = (sessionId: string): string => {
  return `delayed:${sessionId}`;
};

export type DelayedTurn = {
  agentId: number;
  sessionId: string;
  projectId: number;
  actorId?: string;
  toolContext?: Record<string, string>;
  connectionNotice?: boolean;
  authority: WorkAuthority | null;
  authUser: AuthUser | undefined;
};

/** Puts the session's delayed turn `delayMs` away, in place of a pending one. */
export const postponeDelayedTurn = async (
  args: DelayedTurn & { delayMs: number }
): Promise<void> => {
  log('postponeDelayedTurn: session=%s', args.sessionId);
  await replaceItem({
    queue: sessionTurns,
    thread: args.sessionId,
    group: delayedGroup(args.sessionId),
    availableAt: new Date(Date.now() + args.delayMs),
    payload: {
      kind: 'delayed_turn',
      agent_id: args.agentId,
      session_id: args.sessionId,
      actor_id: args.actorId ?? null,
      connection_notice: args.connectionNotice ?? null,
      from_generation: args.authUser?.fromGeneration ?? null,
      tool_call: args.authUser?.toolCall ?? null,
      causation_chain: currentCausationChain(),
      // Sealed whole: it holds an IAM token's own `tool_context` layer.
      authority: sealValue(await storedAuthority(args)),
      ...sealToolContext(args.toolContext),
    },
  });
};

export const cancelDelayedTurn = async (args: {
  sessionId: string;
}): Promise<void> => {
  await discardItems({
    queue: sessionTurns,
    groups: [delayedGroup(args.sessionId)],
  });
};

/**
 * Enqueues the work a settled decision resumes, in the transaction that settles
 * it: neither is ever without the other.
 */
export const enqueueSettledDecision = async (args: {
  decision: { publicId: string; sourceSessionId: string | null };
  toolContext: SealedToolContext;
  transaction: Transaction;
}): Promise<void> => {
  const { decision, transaction } = args;
  log('enqueueSettledDecision: id=%s', decision.publicId);
  await enqueue({
    queue: sessionTurns,
    thread: decision.sourceSessionId ?? undefined,
    transaction,
    payload: {
      kind: 'settled_decision',
      decision_id: decision.publicId,
      causation_chain: currentCausationChain(),
      ...args.toolContext,
    },
  });
};

/**
 * Ends the settled decision's item by leaving the turn that tells the agent,
 * both or neither: a worker that dies between them repeats neither.
 */
export const leaveContinuationTurn = async (args: {
  item: QueueItem;
  message: string;
}): Promise<void> => {
  const { item, message } = args;
  log('leaveContinuationTurn: item=%s', item.publicId);
  await db.sequelize.transaction(async (transaction) => {
    if (!(await completeItem({ item, transaction }))) return;
    await enqueue({
      queue: sessionTurns,
      thread: item.thread ?? undefined,
      transaction,
      payload: {
        ...item.payload,
        kind: 'continuation_turn',
        // It may carry a tool's output, which an agent may retain nowhere.
        message: sealValue(message),
      },
    });
  });
  kickQueue({ queue: sessionTurns });
};

/** The causal chain the item's work belongs to, oldest first. */
export const causationChainOf = (
  payload: Record<string, unknown>
): string[] => {
  const { causation_chain: chain } = payload;
  return Array.isArray(chain)
    ? chain.filter((id) => {
        return typeof id === 'string';
      })
    : [];
};

/** The tool call that sent the delayed message, when one did. */
export const toolCallOf = (
  payload: Record<string, unknown>
): AuthUser['toolCall'] => {
  const { tool_call: call } = payload;
  return isPlainObject(call) &&
    typeof call.generationId === 'string' &&
    typeof call.toolCallId === 'string'
    ? { generationId: call.generationId, toolCallId: call.toolCallId }
    : null;
};
