import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import type { CheckedAnswers } from './approvalEdit';
import type { Transaction } from './dbTransaction';
import type { DecisionOutcome } from './decisionBackends';
import { storeDecisionEvent, UNSETTLED_STATUSES } from './decisionRecord';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:decisions');

/**
 * Every write that moves a decision's status. Each is conditional on the status
 * it leaves, so a decision settles exactly once whichever writer — the
 * evaluation, the lease sweep, a person, the expiry sweep — gets there first;
 * this module is the only writer of `answers`. Each stores the event of the
 * status it gave in its transaction, so no settlement goes unannounced.
 */

/** Runs a write that may move one decision, and stores its event if it did. */
const moveDecision = async (args: {
  /** The ids of the rows it moved. */
  write: (transaction: Transaction) => Promise<number[]>;
}): Promise<boolean> => {
  return db.sequelize.transaction(async (transaction) => {
    const moved = await args.write(transaction);
    for (const decisionDbId of moved) {
      await storeDecisionEvent({ decisionDbId, transaction });
    }
    return moved.length > 0;
  });
};

const idsOf = (rows: Array<{ id?: unknown }>): number[] => {
  return rows.map((row) => {
    return row.id as number;
  });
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
  const written = await moveDecision({
    write: async (transaction) => {
      const [, rows] = await db.Decision.update(columnsOf(args.write, now), {
        where: {
          id: args.decisionDbId,
          status: UNSETTLED_STATUSES,
          ...(args.leaseExpiredBefore
            ? { leaseExpiresAt: { [Op.lt]: args.leaseExpiredBefore } }
            : {}),
        },
        returning: true,
        transaction,
      });
      return idsOf(rows);
    },
  });
  log(
    'settleUnsettled: id=%d status=%s written=%s',
    args.decisionDbId,
    args.write.status,
    written
  );
  return written;
};

/** Answers a `pending` decision not yet past `expires_at`, or holding none. */
export const answerPending = async (args: {
  decisionDbId: number;
  answers: CheckedAnswers;
  answeredBy: object;
  now: Date;
}): Promise<boolean> => {
  const written = await moveDecision({
    write: async (transaction) => {
      const [, rows] = await db.Decision.update(
        {
          status: 'completed',
          answers: args.answers,
          answeredBy: args.answeredBy,
        },
        {
          where: {
            id: args.decisionDbId,
            status: 'pending',
            [Op.or]: [
              { expiresAt: null },
              { expiresAt: { [Op.gt]: args.now } },
            ],
          },
          returning: true,
          transaction,
        }
      );
      return idsOf(rows);
    },
  });
  log('answerPending: id=%d written=%s', args.decisionDbId, written);
  return written;
};

/** Settles a `pending` decision past `expires_at` as `expired`. */
export const expirePending = async (args: {
  where: Record<string, unknown>;
  now: Date;
}): Promise<boolean> => {
  return moveDecision({
    write: async (transaction) => {
      const [, rows] = await db.Decision.update(
        { status: 'expired' },
        {
          where: {
            ...args.where,
            status: 'pending',
            expiresAt: { [Op.lte]: args.now },
          },
          returning: true,
          transaction,
        }
      );
      return idsOf(rows);
    },
  });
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
  const [, rows] = await db.Decision.update(
    { status: 'cancelled' },
    {
      where: { id: args.decisionDbIds, status: 'pending' },
      returning: true,
      transaction: args.transaction,
    }
  );
  log('cancelPending: cancelled=%d', rows.length);
  const ids = idsOf(rows);
  for (const decisionDbId of ids) {
    await storeDecisionEvent({ decisionDbId, transaction: args.transaction });
  }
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
  const written = await moveDecision({
    write: async (transaction) => {
      const [, rows] = await db.Decision.update(
        {
          status: 'cancelled',
          cancelReason: args.reason,
          leaseExpiresAt: null,
        },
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
          returning: true,
          transaction,
        }
      );
      return idsOf(rows);
    },
  });
  log('cancelOpen: id=%d written=%s', args.decisionDbId, written);
  return written;
};

/**
 * Settles as `expired` the `pending` decisions of a decider being deleted,
 * whose questions go with it. Returns their ids, to resume from once committed.
 */
export const expireDeciderPending = async (args: {
  deciderPublicId: string;
  transaction: Transaction;
}): Promise<number[]> => {
  const rows = await db.Decision.findAll({
    where: { deciderId: args.deciderPublicId, status: 'pending' },
    attributes: ['id'],
    transaction: args.transaction,
  });
  if (rows.length === 0) return [];
  const ids = idsOf(rows);
  await db.Decision.update(
    { status: 'expired' },
    { where: { id: ids, status: 'pending' }, transaction: args.transaction }
  );
  for (const decisionDbId of ids) {
    await storeDecisionEvent({ decisionDbId, transaction: args.transaction });
  }
  log(
    'expireDeciderPending: decider=%s expired=%d',
    args.deciderPublicId,
    ids.length
  );
  return ids;
};
