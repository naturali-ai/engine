// Side-effect imports registering the approval resume handlers, so a decision
// this sweep settles resumes its producer in a scheduler-only process too.
import 'src/lib/sessionTurnWorker';
import 'src/lib/tasksApprovalGate';
import 'src/lib/orchestrationEngine';

import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { interruptDecision } from './decisionInterruption';
import { announceDecision } from './decisionRecord';
import { createScheduler, createSweep } from './scheduler';

const log = createDebug('naturali-engine:decisions');

type DecisionInstance = InstanceType<(typeof db)['Decision']>;

/**
 * Settles every decision still unsettled past its lease — the ones a process
 * stopped evaluating with no item of the queue to tell. A live evaluation that outruns its lease loses the same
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
    return interruptDecision({ row, leaseExpiredBefore: now });
  },
  handle: ({ row }) => {
    return announceDecision({ decisionDbId: row.id as number });
  },
});

const scheduler = createScheduler({
  log,
  defaultIntervalMs: 5000,
  envVar: 'DECISIONS_SCHEDULER_INTERVAL_MS',
  sweeps: [sweepInterruptedDecisions],
});

/** Starts the interrupted-decision sweep. Called once from `server.ts`. */
export const startDecisionsScheduler = scheduler.start;
