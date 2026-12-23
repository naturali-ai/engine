import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import type { CheckedAnswers } from './approvalEdit';
import type { Transaction } from './dbTransaction';
import { answersByName } from './deciderQuestions';
import type { DecisionOutcome } from './decisionBackends';
import { enqueueExpiry } from './decisionExpiryQueue';
import { enqueueHeldWork, settleHeldWork } from './decisionHeldWork';
import { decisionSourceResource } from './decisionSource';
import { emitResourceEvent } from './eventBus';
import type { ListOrderItem, ListWhere } from './pagination';
import type { SealedToolContext } from './queuedSecrets';
import { makeResourceAccessor } from './resourceAccessor';
import { rowSrn } from './srnNames';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:decisions');

/**
 * A decision's row and every write that moves its status. Each write is
 * conditional on the status it leaves, so a decision settles exactly once
 * whichever writer — the evaluation, the lease sweep, a person, the expiry
 * — gets there first; this module is the only writer of `answers`.
 */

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

type DecisionInstance = InstanceType<(typeof db)['Decision']>;

export type DecisionRow = DecisionInstance & {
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

const sourceOf = async (row: DecisionRow) => {
  if (!row.sourceType || !row.sourceId) return null;
  const resource = await decisionSourceResource(row);
  return {
    type: row.sourceType,
    id: row.sourceId,
    ...(resource ? { resource } : {}),
    ...(row.sourceNode ? { node: row.sourceNode } : {}),
    ...(row.sourceTransition ? { transition: row.sourceTransition } : {}),
  };
};

export const mapDecision = async (row: DecisionRow) => {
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
    source: await sourceOf(row),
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
 * Called once any write settles a decision — answered, failed, expired or
 * cancelled — so what waits on its settling, whatever the outcome, moves on.
 */
export type DecisionClosedHandler = (args: {
  row: DecisionRow;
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

/**
 * Fires the event of the decision's status, carrying the decision as read
 * now, then resumes what waits on a settled one. Every write that moves a
 * status calls it, so no settlement skips the resume.
 */
export const announceDecision = async (args: {
  decisionDbId: number;
  toolContext?: Record<string, string>;
  answeringGenerationId?: string | null;
}): Promise<void> => {
  const row = await decisions.reload({ id: args.decisionDbId });
  /* istanbul ignore next -- every caller announces a status it just wrote. */
  if (!isAnnouncedStatus(row.status)) return;
  emitResourceEvent({
    type: EVENT_OF_STATUS[row.status],
    projectId: row.projectId,
    projectPublicId: row.project.publicId,
    resourceType: 'decision',
    resourceId: row.publicId,
    data: await mapDecision(row),
  });
  if (!isOpenStatus(row.status)) {
    for (const handler of closedHandlers) {
      await handler({ row });
    }
  }
  await settleHeldWork({
    row,
    toolContext: args.toolContext,
    answeringGenerationId: args.answeringGenerationId,
  });
};

/** What a machine left when it escalated: its answers, or why it gave none. */
export type EscalatedFrom = {
  answerer: { type: string; id?: string } | null;
  answers: unknown;
  error: StoredError | null;
  generation_id: string | null;
};

/**
 * One conditional write of a status, with the queued work it lets go on
 * (`enqueueHeldWork`) or that will expire it, in the same transaction. Returns the ids it moved.
 */
const writeStatus = async (args: {
  values: Record<string, unknown>;
  where: Record<string | symbol, unknown>;
  toolContext?: SealedToolContext;
  transaction?: Transaction;
}): Promise<number[]> => {
  const write = async (transaction: Transaction): Promise<number[]> => {
    const [, rows] = await db.Decision.update(args.values, {
      where: args.where,
      returning: true,
      transaction,
    });
    for (const row of rows) {
      await enqueueHeldWork({
        row,
        toolContext: args.toolContext ?? null,
        transaction,
      });
      await enqueueExpiry({ row, transaction });
    }
    return rows.map((row) => {
      return row.id as number;
    });
  };
  return args.transaction
    ? write(args.transaction)
    : db.sequelize.transaction(write);
};

/**
 * Writes a decision, with the item that expires a pending one. Every decision
 * is created here (`tests/harness/decisionWrites.test.mjs`).
 */
export const insertDecision = (args: {
  values: Record<string, unknown>;
  /** Writes what must commit with it. */
  within?: (args: {
    row: DecisionInstance;
    transaction: Transaction;
  }) => Promise<void>;
  transaction?: Transaction;
}): Promise<DecisionInstance> => {
  const insert = async (transaction: Transaction) => {
    const row = await db.Decision.create(args.values, { transaction });
    await enqueueExpiry({ row, transaction });
    await args.within?.({ row, transaction });
    return row;
  };
  return args.transaction
    ? insert(args.transaction)
    : db.sequelize.transaction(insert);
};

type SettledWrite =
  | {
      status: 'completed';
      outcome: Extract<
        DecisionOutcome<CheckedAnswers>,
        { status: 'completed' }
      >;
    }
  | { status: 'failed'; error: StoredError }
  | {
      status: 'pending';
      escalatedFrom: EscalatedFrom;
      /** Null sets no deadline. */
      expiresInSeconds: number | null;
    };

const columnsOf = (write: SettledWrite, now: Date) => {
  switch (write.status) {
    case 'completed':
      return {
        status: 'completed',
        answers: write.outcome.answers,
        generationId: write.outcome.generationId,
        answeredBy: write.outcome.answeredBy,
        leaseExpiresAt: null,
      };
    case 'failed':
      return { status: 'failed', error: write.error, leaseExpiresAt: null };
    case 'pending':
      return {
        status: 'pending',
        escalatedFrom: write.escalatedFrom,
        expiresAt:
          write.expiresInSeconds === null
            ? null
            : new Date(now.getTime() + write.expiresInSeconds * 1000),
        leaseExpiresAt: null,
      };
  }
};

/**
 * Writes a machine's settlement while the decision is still unsettled. A
 * second writer — the sweep that interrupted it, or a redelivery — finds
 * nothing to update, so a recorded answer is never overwritten.
 */
export const settleUnsettled = async (args: {
  decisionDbId: number;
  write: SettledWrite;
  /** Only rows whose lease ran out before it, for the lease sweep. */
  leaseExpiredBefore?: Date;
}): Promise<boolean> => {
  const now = new Date();
  const moved = await writeStatus({
    values: columnsOf(args.write, now),
    where: {
      id: args.decisionDbId,
      status: UNSETTLED_STATUSES,
      ...(args.leaseExpiredBefore
        ? { leaseExpiresAt: { [Op.lt]: args.leaseExpiredBefore } }
        : {}),
    },
  });
  log(
    'settleUnsettled: id=%d status=%s written=%s',
    args.decisionDbId,
    args.write.status,
    moved.length > 0
  );
  return moved.length > 0;
};

/** Answers a `pending` decision not yet past `expires_at`, or holding none. */
export const answerPending = async (args: {
  decisionDbId: number;
  answers: CheckedAnswers;
  answeredBy: object;
  /** The answer's bag, for the work a generation's decision resumes. */
  toolContext: SealedToolContext;
  now: Date;
}): Promise<boolean> => {
  const moved = await writeStatus({
    values: {
      status: 'completed',
      answers: args.answers,
      answeredBy: args.answeredBy,
    },
    where: {
      id: args.decisionDbId,
      status: 'pending',
      [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gt]: args.now } }],
    },
    toolContext: args.toolContext,
  });
  log('answerPending: id=%d written=%s', args.decisionDbId, moved.length > 0);
  return moved.length > 0;
};

/** Settles a `pending` decision past `expires_at` as `expired`. */
export const expirePending = async (args: {
  where: Record<string, unknown>;
  now: Date;
}): Promise<boolean> => {
  const moved = await writeStatus({
    values: { status: 'expired' },
    where: {
      ...args.where,
      status: 'pending',
      expiresAt: { [Op.lte]: args.now },
    },
  });
  return moved.length > 0;
};

/**
 * Settles `pending` decisions as `cancelled`, a status no answer leaves: the
 * work they held no longer asks the question. Returns the ids it settled, to
 * announce once committed.
 */
export const cancelPending = async (args: {
  decisionDbIds: number[];
  transaction?: Transaction;
}): Promise<number[]> => {
  if (args.decisionDbIds.length === 0) return [];
  const [, rows] = await db.Decision.update(
    { status: 'cancelled' },
    {
      where: { id: args.decisionDbIds, status: 'pending' },
      returning: true,
      transaction: args.transaction,
    }
  );
  log('cancelPending: cancelled=%d', rows.length);
  return rows.map((row) => {
    return row.id as number;
  });
};

/**
 * Settles an open decision as `cancelled` at a caller's request, unless it
 * settled first or a `pending` one is past `expires_at`, which leaves it for
 * the expiry.
 */
export const cancelOpen = async (args: {
  decisionDbId: number;
  reason: string | null;
  now: Date;
}): Promise<boolean> => {
  const [updated] = await db.Decision.update(
    { status: 'cancelled', cancelReason: args.reason, leaseExpiresAt: null },
    {
      where: {
        id: args.decisionDbId,
        [Op.or]: [
          { status: UNSETTLED_STATUSES },
          {
            status: 'pending',
            [Op.or]: [
              { expiresAt: null },
              { expiresAt: { [Op.gt]: args.now } },
            ],
          },
        ],
      },
    }
  );
  log('cancelOpen: id=%d written=%s', args.decisionDbId, updated > 0);
  return updated > 0;
};

/**
 * Settles as `expired` the `pending` decisions of a decider being deleted,
 * whose questions go with it. Returns their ids, to announce once committed.
 */
export const expireDeciderPending = async (args: {
  deciderPublicId: string;
  transaction: Transaction;
}): Promise<number[]> => {
  const ids = await writeStatus({
    values: { status: 'expired' },
    where: { deciderId: args.deciderPublicId, status: 'pending' },
    transaction: args.transaction,
  });
  log(
    'expireDeciderPending: decider=%s expired=%d',
    args.deciderPublicId,
    ids.length
  );
  return ids;
};
