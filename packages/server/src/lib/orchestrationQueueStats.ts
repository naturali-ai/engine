import createDebug from 'debug';

import type { QueueStats } from './orchestration-queue-drivers/types';
import { orchestrationQueue } from './orchestrationQueue';
import { claimLatencySnapshot } from './orchestrationQueueMetrics';
import { queueStats, queueStatsBy } from './queue';

const log = createDebug('naturali-engine:orchestrations');

/** An empty allow-list answers `[]` rather than an invalid `IN ()`. */
const loadPerProject = async (args: {
  projectIds?: number[];
  now: Date;
}): Promise<QueueStats['perProject']> => {
  const { now, projectIds } = args;
  if (projectIds?.length === 0) return [];
  const rows = await queueStatsBy({
    queue: orchestrationQueue,
    by: 'p."public_id"',
    now,
    ...(projectIds && {
      where: 'p."id" IN (:projectIds)',
      replacements: { projectIds },
    }),
  });
  return rows.map((row) => {
    return { projectId: row.value, queued: row.waiting, claimed: row.running };
  });
};

/**
 * A point-in-time snapshot of the Postgres-backed orchestration queue for the
 * queue-stats endpoint. `queueDepth` counts claimable-now unclaimed tasks
 * (backoff-delayed ones are excluded — not claimable yet); `claimedTasks` those
 * holding a valid lease; `oldestQueuedAgeSeconds` the age of the oldest
 * claimable-now task, or `null` when empty; `claimLatencyMs` p50/p95 over a
 * rolling in-process window; `perProject` one row per project with any queued
 * or claimed task.
 *
 * With `projectIds`, `perProject` is restricted to those projects;
 * `undefined` includes all.
 */
export const getPostgresQueueStats = async (args?: {
  projectIds?: number[];
  now?: Date;
}): Promise<QueueStats> => {
  const now = args?.now ?? new Date();
  log('getQueueStats: projectIds=%o', args?.projectIds);

  const [[report], perProject] = await Promise.all([
    queueStats({ queues: [orchestrationQueue], now }),
    loadPerProject({ projectIds: args?.projectIds, now }),
  ]);

  return {
    driver: 'postgres',
    queueDepth: report.waiting,
    claimedTasks: report.running,
    oldestQueuedAgeSeconds: report.oldestWaitingSeconds,
    claimLatencyMs: claimLatencySnapshot({ now: now.getTime() }),
    perProject,
  };
};
