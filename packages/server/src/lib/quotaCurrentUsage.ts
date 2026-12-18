/**
 * What a quota reports as `current_usage`: the count its metric keeps, or
 * `null` for a metric that aggregates the meter at check time.
 */
import { db } from '../db';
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
  // Only `requests` keeps a counter; token/cost windows aggregate the usage
  // meter at check time.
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
