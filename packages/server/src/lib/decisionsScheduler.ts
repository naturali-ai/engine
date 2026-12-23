// Side-effect imports registering the approval resume handlers, so a decision
// this sweep expires resumes its producer in a scheduler-only process too.
import 'src/lib/sessionTurnWorker';
import 'src/lib/tasksApprovalGate';
import 'src/lib/orchestrationEngine';

import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { announceDecision } from './decisionRecord';
import { expirePending, settleUnsettled } from './decisionWrites';
import { createScheduler, createSweep } from './scheduler';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:decisions');

type DecisionInstance = InstanceType<(typeof db)['Decision']>;

const INTERRUPTED: StoredError = {
  code: 'DECISION_INTERRUPTED',
  message:
    'The decision was not settled before its lease expired; request a new one.',
};

/**
 * Settles, as interrupted, a decision whose lease ran out before it settled —
 * or hands it to a person when its decider escalates. Its input is not
 * re-run. Returns whether this call won the write.
 */
export const interruptDecision = (args: {
  row: DecisionInstance;
  now: Date;
}): Promise<boolean> => {
  const { row } = args;
  log('interruptDecision: id=%d', row.id);
  return settleUnsettled({
    decisionDbId: row.id as number,
    leaseExpiredBefore: args.now,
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

/**
 * Settles every decision still unsettled past its lease — the ones a process
 * stopped evaluating. A live evaluation that outruns its lease loses the same
 * way: its late answer finds the decision settled and is discarded. Returns
 * the number settled this tick.
 */
export const sweepInterruptedDecisions = createSweep<DecisionInstance>({
  log,
  name: 'sweepInterruptedDecisions',
  inFlight: new Set<number>(),
  findDue: ({ now, limit }) => {
    return db.Decision.findAll({
      where: {
        status: ['queued', 'running'],
        leaseExpiresAt: { [Op.lt]: now },
      },
      order: [['leaseExpiresAt', 'ASC']],
      limit,
    });
  },
  idOf: (row) => {
    return row.id as number;
  },
  claim: ({ row, now }) => {
    return interruptDecision({ row, now });
  },
  handle: ({ row }) => {
    return announceDecision({ decisionDbId: row.id as number });
  },
});

/** Past it, a decision's own item has expired it if there was one. */
const OVERDUE_MS = 30_000;

/**
 * Settles as `expired` every decision `pending` well past `expires_at`: one a
 * process running the previous release opened, with no item to expire it, while
 * this one deploys.
 */
export const sweepOverdueDecisions = createSweep<DecisionInstance>({
  log,
  name: 'sweepOverdueDecisions',
  inFlight: new Set<number>(),
  findDue: ({ now, limit }) => {
    return db.Decision.findAll({
      where: {
        status: 'pending',
        expiresAt: { [Op.lte]: new Date(now.getTime() - OVERDUE_MS) },
      },
      order: [['expiresAt', 'ASC']],
      limit,
    });
  },
  idOf: (row) => {
    return row.id as number;
  },
  claim: ({ row, now }) => {
    return expirePending({ where: { id: row.id }, now });
  },
  handle: ({ row }) => {
    return announceDecision({ decisionDbId: row.id as number });
  },
});

const scheduler = createScheduler({
  log,
  defaultIntervalMs: 5000,
  envVar: 'DECISIONS_SCHEDULER_INTERVAL_MS',
  sweeps: [sweepInterruptedDecisions, sweepOverdueDecisions],
});

/** Starts the interrupted- and overdue-decision sweeps. Called once from `server.ts`. */
export const startDecisionsScheduler = scheduler.start;
