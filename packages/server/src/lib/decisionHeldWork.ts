import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { chainSettlementOf } from './decisionChain';
import type { DecisionRow } from './decisionRecord';
import { kickQueue } from './queue';
import type { SealedToolContext } from './queuedSecrets';
import { enqueueSettledDecision, sessionTurns } from './sessionTurnQueue';

/**
 * What waits on a decision, and how it goes on once the decision settles. An
 * agent's turn (a held tool call, a question to a person) goes on through the
 * session turn queue, in the transaction that settles the decision; a parked
 * run, transition or node through the handlers its module registers.
 */

type HeldWorkRow = InstanceType<(typeof db)['Decision']>;

/**
 * Called once a decision settles, whoever settled it: how the work that waits
 * on it (a parked run, a task's transition, a playbook node) resumes.
 */
export type DecisionSettledHandler = (args: {
  row: DecisionRow;
  /** The answering request's `tool_context`, held only for this call. */
  toolContext?: Record<string, string>;
  /** The generation whose tool call answered it (`writingGenerationOf`). */
  answeringGenerationId?: string | null;
}) => Promise<void>;

const settledHandlers: DecisionSettledHandler[] = [];

export const registerDecisionSettledHandler = (
  handler: DecisionSettledHandler
): void => {
  settledHandlers.push(handler);
};

type ChainAdvancer = (args: { row: DecisionRow }) => Promise<void>;

let chainAdvancer: ChainAdvancer | null = null;

/** The one function that asks a held call's next decision. */
export const registerDecisionChainAdvancer = (advancer: ChainAdvancer) => {
  chainAdvancer = advancer;
};

/** Asks the next step of an approved decision with steps left. */
export const advanceHeldCall = async (args: {
  row: DecisionRow;
}): Promise<void> => {
  if (!chainAdvancer) {
    throw new Error('No decision chain advancer is registered.');
  }
  await chainAdvancer(args);
};

/**
 * Whether the work a decision holds goes on now: the gate keeps its own, and a
 * failed decision lets it go on only as a chained call's refusal.
 */
const letsWorkGoOn = (row: HeldWorkRow): boolean => {
  if (chainSettlementOf(row) === 'gate') return false;
  return (
    row.status === 'completed' ||
    row.status === 'expired' ||
    (row.status === 'failed' && row.chain !== null)
  );
};

const holdsAgentTurn = (row: HeldWorkRow): boolean => {
  return row.sourceType === 'generation';
};

/** Enqueues the agent's work a decision lets go on; nothing for other work. */
export const enqueueHeldWork = async (args: {
  row: HeldWorkRow;
  toolContext: SealedToolContext;
  transaction: Transaction;
}): Promise<void> => {
  const { row } = args;
  if (!holdsAgentTurn(row) || !letsWorkGoOn(row)) return;
  await enqueueSettledDecision({
    decision: row,
    toolContext: args.toolContext,
    transaction: args.transaction,
  });
};

/**
 * Hands a settled decision to what waits on it: an approved step with steps
 * left asks the next, anything else resumes the work. An agent's is enqueued
 * already, so it only starts.
 */
export const settleHeldWork = async (
  args: Parameters<DecisionSettledHandler>[0]
): Promise<void> => {
  const { row } = args;
  if (!letsWorkGoOn(row)) return;
  if (holdsAgentTurn(row)) {
    kickQueue({ queue: sessionTurns });
    return;
  }
  if (chainSettlementOf(row) === 'advance') {
    await advanceHeldCall({ row });
    return;
  }
  for (const handler of settledHandlers) {
    await handler(args);
  }
};

/**
 * Lets the settlement of a decision the gate held go on with its work. The
 * row's lock orders it with the settling write: whichever is second enqueues.
 */
export const releaseFromGate = async (args: {
  decisionDbId: number;
  chain: object;
}): Promise<void> => {
  await db.sequelize.transaction(async (transaction) => {
    const [, [row]] = await db.Decision.update(
      { chain: args.chain },
      { where: { id: args.decisionDbId }, returning: true, transaction }
    );
    await enqueueHeldWork({ row, toolContext: null, transaction });
  });
};
