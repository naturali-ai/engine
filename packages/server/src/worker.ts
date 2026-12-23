import 'dotenv/config';

import createDebug from 'debug';

import { app } from './app';
import { initializeDatabase, logDatabaseConnectionError } from './db';
import { stopOnSignal } from './lib/backgroundStop';
import { loadBootConfigOrExit } from './lib/bootConfig';
import { startChannelSocketWorker } from './lib/channelSocketWorker';
import { startEvalReaper } from './lib/evaluationWorker';
import { startOrchestrationScheduler } from './lib/orchestrationScheduler';
import { startOrchestrationWorker } from './lib/orchestrationWorker';
import { startQueueWorker } from './lib/queues';
import { prepareSchemaOrExit } from './schema';

const log = createDebug('naturali-engine:worker');

/**
 * Standalone worker entrypoint: the scheduler tick (which enqueues
 * `wake`/`continue` tasks for due and orphaned runs) and the queue worker (which
 * claims and drives every queue's items), and the sockets channels receive on,
 * with no HTTP listener.
 *
 * Orchestration concurrency is capped per process via
 * `ORCHESTRATION_WORKER_CONCURRENCY`; a fleet of P workers bounds it at
 * `P × CONCURRENCY`. On `SIGTERM`/`SIGINT` the process stops claiming and
 * finishes or releases what it holds before exiting. Run the API tier with
 * `ORCHESTRATION_WORKER_DISABLED=true`, `EVAL_WORKER_DISABLED=true`,
 * `INGESTION_WORKER_DISABLED=true` and `PLAYBOOK_WORKER_DISABLED=true` so it
 * stays request-only and this process owns draining.
 */
const startWorker = async () => {
  loadBootConfigOrExit();

  try {
    const database = await initializeDatabase(app);
    await prepareSchemaOrExit({ sequelize: database.sequelize });
    startOrchestrationScheduler();
    startOrchestrationWorker();
    startEvalReaper();
    startQueueWorker();
    startChannelSocketWorker();
    log('startWorker: queue worker running');
  } catch (error) {
    logDatabaseConnectionError(error);
    process.exit(1);
  }
};

stopOnSignal();

startWorker();
