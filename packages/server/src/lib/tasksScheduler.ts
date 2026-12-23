import createDebug from 'debug';

import { createScheduler } from './scheduler';
import {
  queueOverdueDeadlines,
  queueUnheardDispatches,
} from './tasksUnqueuedWork';
import { resumeWorkflowMigrations } from './workflowMigrations';

const scheduler = createScheduler({
  log: createDebug('naturali-engine:tasks'),
  defaultIntervalMs: 5000,
  envVar: 'TASKS_SCHEDULER_INTERVAL_MS',
  sweeps: [
    queueUnheardDispatches,
    queueOverdueDeadlines,
    resumeWorkflowMigrations,
  ],
});

/**
 * Starts the task sweeps: work no queue item names, and interrupted workflow
 * migrations. Called once from `server.ts` at startup; the timer is unref'd and
 * repeated calls are a no-op.
 */
export const startTasksScheduler = scheduler.start;
