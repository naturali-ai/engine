import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import type { CheckedAnswers } from './approvalEdit';
import type { Transaction } from './dbTransaction';
import type { DecisionOutcome } from './decisionBackends';
import { enqueueExpiry } from './decisionExpiryQueue';
import { enqueueHeldWork } from './decisionHeldWork';
import { storeDecisionEvent, UNSETTLED_STATUSES } from './decisionRecord';
import type { SealedToolContext } from './queuedSecrets';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:decisions');

type DecisionInstance = InstanceType<(typeof db)['Decision']>;

/**
 * Every write that creates a decision or moves its status. Each move is
 * conditional on the status it leaves, so a decision settles exactly once
 * whichever writer — the evaluation, the lease sweep, a person, the expiry —
 * gets there first; this module is the only writer of `answers`. Each stores the event of the
 * status it gave in its transaction, so no settlement goes unannounced.
 */

/**
 * One conditional write of a status, with the queued work it lets go on
 * (`enqueueHeldWork`) or that will expire it, and its event in the same
 * transaction. Returns the ids it
 * moved. The events come last, as `storeEvents` asks.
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
    const ids = rows.map((row) => {
      return row.id as number;
    });
    for (const decisionDbId of ids) {
      await storeDecisionEvent({ decisionDbId, transaction });
    }
    return ids;
  };
  return args.transaction
    ? write(args.transaction)
    : db.sequelize.transaction(write);
};

/**
 * Writes a decision, with the item that expires a pending one and its event.
 * Every decision is created here (`tests/harness/decisionWrites.test.mjs`).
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
    if (row.status === 'pending') {
      await storeDecisionEvent({ decisionDbId: row.id as number, transaction });
    }
    return row;
  };
  return args.transaction
    ? insert(args.transaction)
    : db.sequelize.transaction(insert);
};

/** What a machine left when it escalated: its answers, or why it gave none. */
export type EscalatedFrom = {
  answerer: { type: string; id?: string } | null;
  answers: unknown;
  error: StoredError | null;
  generation_id: string | null;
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
 * resume from once committed.
 */
export const cancelPending = async (args: {
  decisionDbIds: number[];
  transaction: Transaction;
}): Promise<number[]> => {
  if (args.decisionDbIds.length === 0) return [];
  const ids = await writeStatus({
    values: { status: 'cancelled' },
    where: { id: args.decisionDbIds, status: 'pending' },
    transaction: args.transaction,
  });
  log('cancelPending: cancelled=%d', ids.length);
  return ids;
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
  const moved = await writeStatus({
    values: {
      status: 'cancelled',
      cancelReason: args.reason,
      leaseExpiresAt: null,
    },
    where: {
      id: args.decisionDbId,
      [Op.or]: [
        { status: UNSETTLED_STATUSES },
        {
          status: 'pending',
          [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gt]: args.now } }],
        },
      ],
    },
  });
  log('cancelOpen: id=%d written=%s', args.decisionDbId, moved.length > 0);
  return moved.length > 0;
};

/**
 * Settles as `expired` the `pending` decisions of a decider being deleted,
 * whose questions go with it. Returns their ids, to resume from once committed.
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
