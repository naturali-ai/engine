/**
 * What a quota reports as `current_usage`: the count its metric keeps, or the
 * total its check compares (`tokens`, `cost_usd`, `units`, `storage_bytes`);
 * `null` for a budget held per actor, per actor group or per project.
 */
import { db } from '../db';
import { findActor } from './actorResolution';
import { quotaWindowAggregate } from './quotaEnforcement';
import { usedRecords } from './quotaRecordCount';
import { RUNS_METRIC, usedRuns } from './quotaRunCount';
import { countsEachProject, isRecordCountMetric } from './quotaShape';
import { usedUnits } from './quotaUnitCount';
import {
  type QuotaWindow,
  STOCK_QUOTA_WINDOW,
  windowKeyFor,
  windowResetsAt,
} from './quotaWindows';
import {
  lastSnapshotStoredBytes,
  organizationSnapshotStoredBytes,
} from './usageStorage';

type QuotaInstance = InstanceType<(typeof db)['Quota']>;

export type CurrentUsage = {
  windowKey: string;
  count: number;
  /** Null for a record count, which no window reset clears. */
  resetsAt: Date | null;
} | null;

const HELD_PER_ENTITY = new Set(['actor', 'actor_group']);

/** The metrics a window sums over whom the quota's scope names. */
const WINDOW_TOTAL_METRICS = new Set(['tokens', 'cost_usd', 'units']);

/** The stored footprint `assertStorageQuota` compares, before a write's delta. */
const storedBytes = async (args: { quota: QuotaInstance }): Promise<number> => {
  const { projectId, organizationId } = args.quota;
  if (projectId !== null) {
    return (await lastSnapshotStoredBytes({ projectId }))?.bytes ?? 0;
  }
  if (organizationId === null) return 0;
  return organizationSnapshotStoredBytes({ organizationId });
};

/** The internal id a ref'd agent or actor quota narrows to. */
const scopeRefInternalId = async (args: {
  quota: QuotaInstance;
}): Promise<number | null> => {
  const { scope, scopeRef, projectId } = args.quota;
  if (scopeRef == null || projectId == null) return null;
  const query = {
    where: { publicId: scopeRef, projectId },
    attributes: ['id'],
  };
  const row =
    scope === 'agent' ? await db.Agent.findOne(query) : await findActor(query);
  return row ? Number(row.get('id')) : null;
};

/**
 * What the quota's `scope_ref` narrows its window to; null for an agent or
 * actor that is gone, which has spent nothing. A group's usage names it by
 * public id, so it needs no row.
 */
const scopeNarrowing = async (args: {
  quota: QuotaInstance;
}): Promise<{
  agentInternalId: number | null;
  actorInternalId: number | null;
  actorGroupId: string | null;
} | null> => {
  const { scope, scopeRef } = args.quota;
  const none = {
    agentInternalId: null,
    actorInternalId: null,
    actorGroupId: null,
  };
  if (scopeRef == null) return none;
  if (scope === 'actor_group') return { ...none, actorGroupId: scopeRef };
  if (scope !== 'agent' && scope !== 'actor') return none;
  const id = await scopeRefInternalId(args);
  if (id === null) return null;
  return scope === 'agent'
    ? { ...none, agentInternalId: id }
    : { ...none, actorInternalId: id };
};

const windowTotal = async (args: {
  quota: QuotaInstance;
  now: Date;
}): Promise<CurrentUsage> => {
  const { quota, now } = args;
  // A null ref is one budget per actor, or per group: no one total to report.
  if (HELD_PER_ENTITY.has(quota.scope) && quota.scopeRef == null) return null;
  const window = quota.window as QuotaWindow;
  const usage = (count: number): CurrentUsage => {
    return {
      windowKey: windowKeyFor({ window, now }),
      count,
      resetsAt: windowResetsAt({ window, now }),
    };
  };
  if (quota.metric === 'units') {
    return usage(await usedUnits({ quota, heldBy: quota.scopeRef, now }));
  }
  const narrowing = await scopeNarrowing({ quota });
  if (!narrowing) return usage(0);
  const { total } = await quotaWindowAggregate({
    quota,
    projectId: quota.projectId,
    ...narrowing,
    now,
  });
  return usage(total);
};

export const loadCurrentUsage = async (args: {
  quota: QuotaInstance;
  now: Date;
}): Promise<CurrentUsage> => {
  const { metric } = args.quota;
  if (countsEachProject(args.quota)) return null;
  if (isRecordCountMetric(metric)) {
    return {
      windowKey: STOCK_QUOTA_WINDOW,
      count: await usedRecords({ metric, quota: args.quota }),
      resetsAt: null,
    };
  }
  if (metric === 'storage_bytes') {
    return {
      windowKey: STOCK_QUOTA_WINDOW,
      count: await storedBytes(args),
      resetsAt: null,
    };
  }
  if (metric === RUNS_METRIC) {
    const { windowKey, used } = await usedRuns(args);
    const window = args.quota.window as QuotaWindow;
    return {
      windowKey,
      count: used,
      resetsAt: windowResetsAt({ ...args, window }),
    };
  }
  if (WINDOW_TOTAL_METRICS.has(metric)) return windowTotal(args);
  if (metric !== 'requests') return null;

  const windowKey = windowKeyFor({
    window: args.quota.window as QuotaWindow,
    now: args.now,
  });
  const counter = await db.QuotaWindowCounter.findOne({
    where: {
      quotaId: Number(args.quota.get('id')),
      windowKey,
    },
  });
  return {
    windowKey,
    count: counter ? Number(counter.count) : 0,
    resetsAt: windowResetsAt({
      window: args.quota.window as QuotaWindow,
      now: args.now,
    }),
  };
};
