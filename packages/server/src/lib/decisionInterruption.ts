import createDebug from 'debug';

import type { db } from '../db';
import { settleUnsettled } from './decisionWrites';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:decisions');

const INTERRUPTED: StoredError = {
  code: 'DECISION_INTERRUPTED',
  message:
    'The decision was not settled before its lease expired; request a new one.',
};

/**
 * Settles, as interrupted, a decision whose evaluation stopped before it
 * settled — or hands it to a person when its decider escalates. Its input is not
 * re-run. Returns whether this call won the write.
 */
export const interruptDecision = (args: {
  row: InstanceType<(typeof db)['Decision']>;
  /** Only while its lease ran out before it, for the lease sweep. */
  leaseExpiredBefore?: Date;
}): Promise<boolean> => {
  const { row } = args;
  log('interruptDecision: id=%d', row.id);
  return settleUnsettled({
    decisionDbId: row.id as number,
    leaseExpiredBefore: args.leaseExpiredBefore,
    write:
      row.escalationExpiresIn === null
        ? { status: 'failed', error: INTERRUPTED }
        : {
            status: 'pending',
            expiresInSeconds: row.escalationExpiresIn,
            escalatedFrom: {
              answerer:
                row.answererType && row.answererId
                  ? { type: row.answererType, id: row.answererId }
                  : null,
              answers: null,
              error: INTERRUPTED,
              generation_id: null,
            },
          },
  });
};
