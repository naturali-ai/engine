/**
 * What a `runs` quota measures: one run per distinct generation plus one per
 * `tool_execution` event, read from the usage meter over the quota's window.
 * The same figures the usage rollup answers with `include=distinct`
 * (`totals.distinct.generations`) and the `tool_execution` bucket's
 * `event_count`, counted per project and summed.
 *
 * A deleted project's events go with it, so its runs in the open window are
 * carried into each of its organization's `runs` quotas at deletion, as that
 * quota's `quota_window_counters` row for the window.
 */
import createDebug from 'debug';

import { db } from '../db';
import { type QuotaWindow, windowKeyFor, windowStartsAt } from './quotaWindows';
import { asSqlRow, readSqlCount } from './sqlRow';
import { TOOL_EXECUTION_METER_TYPE } from './usageToolRecording';

const log = createDebug('naturali-engine:quotas');

type QuotaInstance = InstanceType<(typeof db)['Quota']>;

export const RUNS_METRIC = 'runs';

/** Runs of each project since `from`, summed. */
export const countRuns = async (args: {
  projectIds: number[];
  from: Date;
}): Promise<number> => {
  if (args.projectIds.length === 0) return 0;
  const [rows] = await db.sequelize.query(
    `SELECT COUNT(DISTINCT e."generation_public_id")
            + COUNT(*) FILTER (WHERE e."meter_type" = :toolMeter) AS runs
       FROM "usage_events" e
      WHERE e."project_id" IN (:projectIds)
        AND e."created_at" >= :from
      GROUP BY e."project_id"`,
    {
      replacements: {
        projectIds: args.projectIds,
        from: args.from,
        toolMeter: TOOL_EXECUTION_METER_TYPE,
      },
    }
  );
  return rows.reduce<number>((sum, row) => {
    return sum + readSqlCount(asSqlRow(row), 'runs');
  }, 0);
};

const internalId = (quota: QuotaInstance): number => {
  return (quota as unknown as { id: number }).id;
};

const carriedRuns = async (args: {
  quota: QuotaInstance;
  windowKey: string;
}): Promise<number> => {
  const counter = await db.QuotaWindowCounter.findOne({
    where: { quotaId: internalId(args.quota), windowKey: args.windowKey },
    attributes: ['count'],
  });
  return counter ? Number(counter.count) : 0;
};

const quotaProjectIds = async (quota: QuotaInstance): Promise<number[]> => {
  if (quota.organizationId === null) {
    return quota.projectId === null ? [] : [quota.projectId];
  }
  const projects = await db.Project.findAll({
    where: { organizationId: quota.organizationId },
    attributes: ['id'],
  });
  return projects.map((project) => {
    return project.id as number;
  });
};

/** A `runs` quota's count in the window `now` falls in, carried runs included. */
export const usedRuns = async (args: {
  quota: QuotaInstance;
  now: Date;
}): Promise<{ windowKey: string; used: number }> => {
  const window = args.quota.window as QuotaWindow;
  const windowKey = windowKeyFor({ window, now: args.now });
  const counted = await countRuns({
    projectIds: await quotaProjectIds(args.quota),
    from: windowStartsAt({ window, now: args.now }),
  });
  const carried =
    args.quota.organizationId === null
      ? 0
      : await carriedRuns({ quota: args.quota, windowKey });
  return { windowKey, used: counted + carried };
};

/**
 * Adds a project's runs in each open window to its organization's `runs`
 * quotas, before the project and its events are deleted.
 */
export const carryDeletedProjectRuns = async (args: {
  projectId: number;
}): Promise<void> => {
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['organizationId'],
  });
  const organizationId = project?.organizationId ?? null;
  if (organizationId === null) return;
  const quotas = (await db.Quota.findAll({
    where: { organizationId, metric: RUNS_METRIC },
  })) as QuotaInstance[];
  const now = new Date();
  for (const quota of quotas) {
    const window = quota.window as QuotaWindow;
    const windowKey = windowKeyFor({ window, now });
    const runs = await countRuns({
      projectIds: [args.projectId],
      from: windowStartsAt({ window, now }),
    });
    log(
      'carryDeletedProjectRuns: project=%d quota=%s window=%s runs=%d',
      args.projectId,
      quota.publicId,
      windowKey,
      runs
    );
    if (runs === 0) continue;
    await db.sequelize.query(
      `DELETE FROM "quota_window_counters"
        WHERE "quota_id" = :quotaId AND "window_key" <> :windowKey`,
      { replacements: { quotaId: internalId(quota), windowKey } }
    );
    await db.sequelize.query(
      `INSERT INTO "quota_window_counters" ("quota_id", "window_key", "count", "updated_at")
       VALUES (:quotaId, :windowKey, :runs, :now)
       ON CONFLICT ("quota_id", "window_key")
       DO UPDATE SET "count" = "quota_window_counters"."count" + :runs, "updated_at" = :now`,
      { replacements: { quotaId: internalId(quota), windowKey, runs, now } }
    );
  }
};
