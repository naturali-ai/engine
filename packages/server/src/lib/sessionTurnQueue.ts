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
import { decryptValue, encryptValue } from './secrets';
import { isStringRecord } from './stringBag';
import { acceptQueuedToolContext } from './toolContextCarrier';
import { storedAuthority, type WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:sessions');

/**
 * Enough attempts, `sessionTurnWorker.ts` spacing them, to outlast a session
 * left marked as generating by a process that died.
 */
export const sessionTurns = {
  name: 'session_turns',
  attempts: 12,
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return 60_000;
  },
} satisfies Queue;

/** A `tool_context` in the only form an item stores it: `sealToolContext`. */
export type SealedToolContext = { tool_context: string } | null;

/**
 * A bag may carry a person's credential: it is stored encrypted, and leaves
 * the item once the turn starts or the item fails (`withoutPrivateFields`).
 */
export const sealToolContext = (
  toolContext: Record<string, string> | undefined
): SealedToolContext => {
  const accepted = acceptQueuedToolContext(toolContext);
  return accepted
    ? { tool_context: encryptValue(JSON.stringify(accepted)) }
    : null;
};

/** Null for text that is no JSON: the parser's own error quotes the text. */
const parseBag = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** The bag an item stores, or undefined for none. */
export const openToolContext = (
  payload: Record<string, unknown>
): Record<string, string> | undefined => {
  if (typeof payload.tool_context !== 'string') return undefined;
  const bag = parseBag(decryptValue(payload.tool_context));
  if (!isStringRecord(bag)) {
    throw new Error('A queued turn stores a tool_context it cannot read.');
  }
  return bag;
};

/** What a continuation turn tells its agent. */
export const openMessage = (payload: Record<string, unknown>): string => {
  return decryptValue(String(payload.message));
};

/** What an item keeps once its turn starts or it fails: which work it was. */
export const withoutPrivateFields = (
  payload: Record<string, unknown>
): Record<string, unknown> => {
  return Object.fromEntries(
    Object.entries(payload).filter(([key]) => {
      return key !== 'tool_context' && key !== 'message';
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
      authority: await storedAuthority(args),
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
        message: encryptValue(message),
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
