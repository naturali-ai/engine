import createDebug from 'debug';

import { sweepPendingReplies } from './conversationTurnRecovery';
import { sweepExpiredGenerations } from './generationSweep';
import { createScheduler } from './scheduler';

const log = createDebug('naturali-engine:generation-sweep');

const DEFAULT_INTERVAL_MS = 60 * 1000;

const scheduler = createScheduler({
  log,
  defaultIntervalMs: DEFAULT_INTERVAL_MS,
  envVar: 'GENERATION_SWEEP_INTERVAL_MS',
  disabledEnvVar: 'GENERATION_SWEEP_DISABLED',
  sweeps: [sweepExpiredGenerations, sweepPendingReplies],
});

export const startGenerationSweepScheduler = scheduler.start;
export const stopGenerationSweepScheduler = scheduler.stop;
