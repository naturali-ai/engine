/** What `current_usage` reports for a quota, per metric. */
import { db } from '../db';
import { RUNS_METRIC, usedRuns } from './quotaRunCount';
import { TRIGGERS_METRIC, usedTriggers } from './quotaTriggers';
import { type QuotaWindow, windowKeyFor, windowResetsAt } from './quotaWindows';

type QuotaInstance = InstanceType<(typeof db)['Quota']>;

export type CurrentUsage = {
  windowKey: string;
  count: number;
  /** Null for a count, which no window resets. */
  resetsAt: Date | null;
} | null;

export const loadCurrentUsage = async (args: {
  quota: QuotaInstance;
  now: Date;
}): Promise<CurrentUsage> => {
  if (args.quota.metric === TRIGGERS_METRIC) {
    return {
      windowKey: args.quota.window,
      count: await usedTriggers({ quota: args.quota }),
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
      quotaId: (args.quota as unknown as { id: number }).id,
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
