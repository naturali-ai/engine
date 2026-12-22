import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { answersByName } from './deciderQuestions';
import { chainSettlementOf } from './decisionChain';
import { decisionSourceResource } from './decisionSource';
import { emitResourceEvent } from './eventBus';
import type { ListOrderItem, ListWhere } from './pagination';
import { makeResourceAccessor } from './resourceAccessor';
import { rowSrn } from './srnNames';

/** A decision's row, its wire shape and what follows a move of its status. */

export const DECISION_STATUSES = [
  'queued',
  'running',
  'pending',
  'completed',
  'failed',
  'expired',
  'cancelled',
] as const;

export type DecisionStatus = (typeof DECISION_STATUSES)[number];

export const UNSETTLED_STATUSES: DecisionStatus[] = ['queued', 'running'];

/**
 * Not yet answered, failed, expired or cancelled: what a task waiting on the
 * decision stays blocked by, and what a caller may cancel.
 */
export const OPEN_DECISION_STATUSES = [
  ...UNSETTLED_STATUSES,
  'pending',
] as const satisfies readonly DecisionStatus[];

/**
 * How long the evaluating process owns an unsettled decision. Past it, the
 * sweep in `decisionsScheduler.ts` settles the decision as interrupted.
 */
export const DECISION_LEASE_MS = 15 * 60 * 1000;

export type DecisionRow = InstanceType<(typeof db)['Decision']> & {
  project: { publicId: string };
};

const decisionIncludes = () => {
  return [{ model: db.Project, as: 'project' }];
};

export const decisions = makeResourceAccessor<DecisionRow>({
  model: () => {
    return db.Decision;
  },
  includes: decisionIncludes,
  label: 'Decision',
});

/** One page of decisions, each with what {@link mapDecision} reads. */
export const findDecisionRows = (args: {
  where?: ListWhere;
  limit?: number;
  order: ListOrderItem[];
}): Promise<DecisionRow[]> => {
  return db.Decision.findAll({
    where: args.where,
    include: decisionIncludes(),
    order: args.order,
    limit: args.limit,
  }) as Promise<DecisionRow[]>;
};

const answererOfRow = (row: DecisionRow) => {
  if (!row.answererType) return null;
  return row.answererId
    ? { type: row.answererType, id: row.answererId }
    : { type: row.answererType };
};

/** The wire shape of a frozen proposed action. */
export type WireProposedAction = {
  tool_id: string;
  action?: string;
  arguments: object;
} | null;

const proposedActionOf = (row: DecisionRow): WireProposedAction => {
  const proposed = row.proposedAction;
  if (!proposed) return null;
  return {
    tool_id: proposed.toolId,
    ...(proposed.action !== undefined ? { action: proposed.action } : {}),
    arguments: proposed.arguments,
  };
};

const sourceOf = async (
  row: DecisionRow,
  options?: { transaction?: Transaction }
) => {
  if (!row.sourceType || !row.sourceId) return null;
  const resource = await decisionSourceResource(row, options);
  return {
    type: row.sourceType,
    id: row.sourceId,
    ...(resource ? { resource } : {}),
    ...(row.sourceNode ? { node: row.sourceNode } : {}),
    ...(row.sourceTransition ? { transition: row.sourceTransition } : {}),
  };
};

export const mapDecision = async (
  row: DecisionRow,
  options?: { transaction?: Transaction }
) => {
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'decision', row }),
    project_id: row.project.publicId,
    decider_id: row.deciderId,
    decider_version: row.deciderVersion,
    questions: row.questions,
    answerer: answererOfRow(row),
    status: row.status,
    input: row.input ?? null,
    answers: row.answers,
    answers_by_name: answersByName(row.answers),
    answered_by: row.answeredBy,
    cancel_reason: row.cancelReason ?? null,
    escalated_from: row.escalatedFrom,
    expires_at: row.expiresAt,
    error: row.error,
    generation_id: row.generationId,
    metadata: row.metadata ?? undefined,
    proposed_action: proposedActionOf(row),
    reasoning: row.reasoning ?? null,
    evidence: row.evidence ?? null,
    predicted_impact: row.predictedImpact ?? null,
    dedup_key: row.dedupKey ?? null,
    previous_decision_id: row.previousDecisionId ?? null,
    policy_version: row.policyVersion ?? null,
    source: await sourceOf(row, options),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

export type MappedDecision = Awaited<ReturnType<typeof mapDecision>>;

const EVENT_OF_STATUS = {
  pending: 'decisions.pending',
  completed: 'decisions.completed',
  failed: 'decisions.failed',
  expired: 'decisions.expired',
  cancelled: 'decisions.cancelled',
} as const;

const isAnnouncedStatus = (
  status: string
): status is keyof typeof EVENT_OF_STATUS => {
  return status in EVENT_OF_STATUS;
};

/**
 * Called once a decision settles, whoever settled it: how the work that waits
 * on it (a held tool call, a parked run or transition) resumes.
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

/**
 * Called by any write that settles a decision — answered, failed, expired or
 * cancelled — in its transaction, so what waits on its settling, whatever the
 * outcome, moves on with it.
 */
export type DecisionClosedHandler = (args: {
  row: DecisionRow;
  transaction: Transaction;
}) => Promise<void>;

const closedHandlers: DecisionClosedHandler[] = [];

export const registerDecisionClosedHandler = (
  handler: DecisionClosedHandler
): void => {
  closedHandlers.push(handler);
};

const isOpenStatus = (status: string): boolean => {
  return (OPEN_DECISION_STATUSES as readonly string[]).includes(status);
};

type ChainAdvancer = DecisionSettledHandler;

let chainAdvancer: ChainAdvancer | null = null;

/** The one function that asks a held call's next decision. */
export const registerDecisionChainAdvancer = (advancer: ChainAdvancer) => {
  chainAdvancer = advancer;
};

/**
 * Hands a settled decision to what waits on it: the gate keeps its own, an
 * approved step with steps left asks the next, anything else resumes the
 * work. A failed chained decision resumes it too, as a refusal.
 */
export const settleHeldWork = async (
  args: Parameters<DecisionSettledHandler>[0]
): Promise<void> => {
  const { row } = args;
  const settlement = chainSettlementOf(row);
  if (settlement === 'gate') return;
  if (settlement === 'advance') {
    if (!chainAdvancer)
      throw new Error('No decision chain advancer is registered.');
    await chainAdvancer(args);
    return;
  }
  const failedInChain = row.status === 'failed' && row.chain !== null;
  if (
    row.status !== 'completed' &&
    row.status !== 'expired' &&
    !failedInChain
  ) {
    return;
  }
  for (const handler of settledHandlers) {
    await handler(args);
  }
};

/**
 * Stores the event of the status a write just gave the decision, carrying it
 * as the write left it. Every write that moves a status calls it, in its
 * transaction.
 */
export const storeDecisionEvent = async (args: {
  decisionDbId: number;
  transaction: Transaction;
}): Promise<void> => {
  const { transaction } = args;
  const row = await decisions.reload(
    { id: args.decisionDbId },
    { transaction }
  );
  /* istanbul ignore next -- every caller announces a status it just wrote. */
  if (!isAnnouncedStatus(row.status)) return;
  await emitResourceEvent({
    transaction,
    type: EVENT_OF_STATUS[row.status],
    projectId: row.projectId,
    projectPublicId: row.project.publicId,
    resourceType: 'decision',
    resourceId: row.publicId,
    data: await mapDecision(row, { transaction }),
  });
  if (isOpenStatus(row.status)) return;
  for (const handler of closedHandlers) {
    await handler({ row, transaction });
  }
};

/**
 * Resumes what waits on a settled decision, once its write is committed. Every
 * write that moves a status calls it, so no settlement skips the resume.
 */
export const announceDecision = async (args: {
  decisionDbId: number;
  toolContext?: Record<string, string>;
  answeringGenerationId?: string | null;
}): Promise<void> => {
  await settleHeldWork({
    row: await decisions.reload({ id: args.decisionDbId }),
    toolContext: args.toolContext,
    answeringGenerationId: args.answeringGenerationId,
  });
};
