/**
 * Queues the work a previous release left with no item on the internal queue:
 * executions it queued, and ones it claimed under a lease that lapsed. Fails
 * as interrupted the exports it rendered in a process that stopped. Each sweep
 * only enqueues or settles; the queue claims and runs.
 */
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { enqueueExecution } from './playbookQueues';
import { kickPlaybookWorker } from './playbookWorker';
import { createScheduler, type Sweep } from './scheduler';

const log = createDebug('naturali-engine:playbookUnqueuedWork');

const BATCH = 500;

type ExecutionRow = InstanceType<(typeof db)['PlaybookExecution']>;

/**
 * Enqueues the queued executions of cases and projects that accept work; one
 * holding an item is enqueued again as a no-op. Answers how many it enqueued.
 */
const enqueueQueued = async (): Promise<number> => {
  const rows = await db.PlaybookExecution.findAll({
    where: { status: 'queued' },
    attributes: ['id', 'caseId'],
    include: [
      {
        model: db.PlaybookCase,
        as: 'case',
        required: true,
        attributes: [],
        where: { pauseRequestedAt: null },
        include: [
          {
            model: db.Project,
            as: 'project',
            required: true,
            attributes: [],
            where: { pausedAt: null },
          },
        ],
      },
    ],
    order: [['id', 'ASC']],
    limit: BATCH,
  });
  let enqueued = 0;
  for (const row of rows) {
    const added = await enqueueExecution({
      executionId: row.id as number,
      caseDbId: row.caseId,
    });
    if (added) enqueued += 1;
  }
  return enqueued;
};

/** Hands a lapsed claim to the queue: the item decides parked or interrupted. */
const enqueueLapsed = async (row: ExecutionRow): Promise<boolean> => {
  return db.sequelize.transaction(async (transaction) => {
    const [taken] = await db.PlaybookExecution.update(
      { leaseExpiresAt: null },
      {
        where: {
          id: row.id as number,
          status: 'running',
          leaseExpiresAt: row.leaseExpiresAt,
        },
        transaction,
      }
    );
    if (taken === 0) return false;
    await enqueueExecution({
      executionId: row.id as number,
      caseDbId: row.caseId,
      transaction,
    });
    return true;
  });
};

/**
 * Enqueues every queued execution holding no item, and hands each `running`
 * one past a previous release's lease to the queue. Answers how many it
 * enqueued.
 */
export const queueUnqueuedPlaybookExecutions: Sweep = async (args) => {
  const now = args?.now ?? new Date();
  let enqueued = await enqueueQueued();
  const lapsed = await db.PlaybookExecution.findAll({
    where: { status: 'running', leaseExpiresAt: { [Op.lt]: now } },
    attributes: ['id', 'caseId', 'leaseExpiresAt'],
    limit: BATCH,
  });
  for (const row of lapsed) {
    if (await enqueueLapsed(row)) enqueued += 1;
  }
  log('queueUnqueuedPlaybookExecutions: enqueued=%d', enqueued);
  if (enqueued > 0) kickPlaybookWorker();
  return enqueued;
};

/**
 * Fails, as interrupted, every export a previous release was rendering past
 * its lease. Never rendered again on its own: its tool may have done more than
 * answer a file.
 */
export const recoverPlaybookExports: Sweep = async (args) => {
  const now = args?.now ?? new Date();
  const [count] = await db.PlaybookExport.update(
    {
      status: 'failed',
      error: {
        code: 'PLAYBOOK_EXPORT_INTERRUPTED',
        message: 'The process rendering this export stopped before it settled.',
      },
      leaseExpiresAt: null,
      finishedAt: now,
    },
    { where: { status: 'running', leaseExpiresAt: { [Op.lt]: now } } }
  );
  log('recoverPlaybookExports: %d interrupted', count);
  return count;
};

const scheduler = createScheduler({
  log,
  defaultIntervalMs: 30_000,
  envVar: 'PLAYBOOK_SCHEDULER_INTERVAL_MS',
  disabledEnvVar: 'PLAYBOOK_WORKER_DISABLED',
  sweeps: [queueUnqueuedPlaybookExecutions, recoverPlaybookExports],
});

/** Starts the sweeps. Called once from `server.ts`. */
export const startPlaybookScheduler = scheduler.start;
