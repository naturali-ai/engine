import createDebug from 'debug';

import { createScheduler } from './scheduler';
import { runStorageSnapshot } from './usageStorage';

const log = createDebug('naturali-engine:usage');

const DAILY_MS = 24 * 60 * 60 * 1000;

const scheduler = createScheduler({
  log,
  defaultIntervalMs: DAILY_MS,
  envVar: 'USAGE_STORAGE_SNAPSHOT_INTERVAL_MS',
  disabledEnvVar: 'USAGE_STORAGE_SNAPSHOT_DISABLED',
  sweeps: [runStorageSnapshot],
});

/** Starts the daily storage-metering snapshot. Called once from `server.ts`. */
export const startUsageStorageScheduler = scheduler.start;
