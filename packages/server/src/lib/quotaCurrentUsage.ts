/**
 * What a quota reports as `current_usage`: the count its metric keeps, or the
 * window total its check compares (`tokens`, `cost_usd`); `null` for a stored
 * total and for a budget held per actor.
 */
import { db } from '../db';
import { quotaWindowAggregate } from './quotaEnforcement';
import { RUNS_METRIC, usedRuns } from './quotaRunCount';
import { TRIGGERS_METRIC, usedTriggers } from './quotaTriggers';
import {
  type QuotaWindow,
  STOCK_QUOTA_WINDOW,
  windowKeyFor,
  windowResetsAt,
} from './quotaWindows';

type QuotaInstance = InstanceType<(typeof db)['Quota']>;

export type CurrentUsage = {
  windowKey: string;
  count: number;
  /** Null for a record count, which no window reset clears. */
  resetsAt: Date | null;
} | null;

const SPEND_METRICS = new Set(['tokens', 'cost_usd']);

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
    scope === 'agent'
      ? await db.Agent.findOne(query)
      : await db.Actor.findOne(query);
  return row ? Number(row.get('id')) : null;
};

const windowTotal = async (args: {
  quota: QuotaInstance;
  now: Date;
}): Promise<CurrentUsage> => {
  const { quota, now } = args;
  // A null-ref actor quota is one budget per actor: no one total to report.
  if (quota.scope === 'actor' && quota.scopeRef == null) return null;
  const window = quota.window as QuotaWindow;
  const usage = (count: number): CurrentUsage => {
    return {
      windowKey: windowKeyFor({ window, now }),
      count,
      resetsAt: windowResetsAt({ window, now }),
    };
  };
  const narrows =
    quota.scopeRef != null &&
    (quota.scope === 'agent' || quota.scope === 'actor');
  const narrowed = narrows ? await scopeRefInternalId({ quota }) : null;
  // A ref naming an agent or actor that is gone has spent nothing.
  if (narrows && narrowed === null) return usage(0);
  const { total } = await quotaWindowAggregate({
    quota,
    projectId: quota.projectId,
    agentInternalId: quota.scope === 'agent' ? narrowed : null,
    actorInternalId: quota.scope === 'actor' ? narrowed : null,
    now,
  });
  return usage(total);
};

export const loadCurrentUsage = async (args: {
  quota: QuotaInstance;
  now: Date;
}): Promise<CurrentUsage> => {
  if (args.quota.metric === TRIGGERS_METRIC) {
    return {
      windowKey: STOCK_QUOTA_WINDOW,
      count: await usedTriggers(args),
      resetsAt: null,
    };
  }
  if (args.quota.metric === RUNS_METRIC) {
    const { windowKey, used } = await usedRuns(args);
    const window = args.quota.window as QuotaWindow;
    return {
      windowKey,
      count: used,
      resetsAt: windowResetsAt({ ...args, window }),
    };
  }
  if (SPEND_METRICS.has(args.quota.metric)) return windowTotal(args);
  if (args.quota.metric !== 'requests') return null;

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
