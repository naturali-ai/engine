import { db } from '../db';
import type { Transaction } from './dbTransaction';
import type { SubscriptionQuota } from './quotaTerms';
import { emitLoadedRecordEvent } from './recordEvents';
import { firedKeysPrefix, subscriptionQuotaKey } from './subscriptionQuotas';
import { readWrittenSubscription } from './subscriptions';

type FiredWindow = {
  quota: SubscriptionQuota;
  windowKey: string;
  /** The `key` a `per_key` quota's breach is of. */
  key?: string;
};

/** The window and the limit it was crossed at: a changed limit fires again. */
const firedValue = ({ quota, windowKey }: FiredWindow): string => {
  return `${windowKey}:${quota.limit}`;
};

export const isSubscriptionWindowFired = async (
  args: FiredWindow
): Promise<boolean> => {
  const row = await db.Subscription.findByPk(args.quota.subscription.id, {
    attributes: ['firedQuotaWindows'],
  });
  return (
    row?.firedQuotaWindows[subscriptionQuotaKey(args)] === firedValue(args)
  );
};

/**
 * Forgets what the quota fired, so its next breach fires again: for `keys`
 * alone when it is `per_key`.
 */
export const clearSubscriptionWindowFired = async (args: {
  quota: SubscriptionQuota;
  keys: string[];
  transaction: Transaction;
}): Promise<void> => {
  const { quota, transaction } = args;
  const cleared = new Set(
    quota.perKey
      ? args.keys.map((key) => {
          return subscriptionQuotaKey({ quota, key });
        })
      : [subscriptionQuotaKey({ quota })]
  );
  const row = await db.Subscription.findByPk(quota.subscription.id, {
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (!row) return;
  const fired = Object.entries(row.firedQuotaWindows);
  const left = fired.filter(([entry]) => {
    return !cleared.has(entry);
  });
  if (left.length === fired.length) return;
  await row.update(
    { firedQuotaWindows: Object.fromEntries(left) },
    { transaction, silent: true }
  );
};

/** What is still worth keeping: not the past windows of a quota's keys. */
const keptWindows = (args: {
  fired: Record<string, string>;
  breach: FiredWindow;
}): Record<string, string> => {
  const { fired, breach } = args;
  if (!breach.quota.perKey) return fired;
  const prefix = firedKeysPrefix(breach.quota);
  return Object.fromEntries(
    Object.entries(fired).filter(([entry, value]) => {
      return (
        !entry.startsWith(prefix) || value.startsWith(`${breach.windowKey}:`)
      );
    })
  );
};

/** Marks the window fired on the subscription, with the event announcing it. */
export const markSubscriptionWindowFired = async (
  args: FiredWindow & {
    projectId: number;
    projectPublicId: string;
    observedValue: number;
    now: Date;
  }
): Promise<void> => {
  const { quota } = args;
  const entry = subscriptionQuotaKey(args);
  await db.sequelize.transaction(async (transaction) => {
    const row = await db.Subscription.findByPk(quota.subscription.id, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!row || row.firedQuotaWindows[entry] === firedValue(args)) return;
    await row.update(
      {
        firedQuotaWindows: {
          ...keptWindows({ fired: row.firedQuotaWindows, breach: args }),
          [entry]: firedValue(args),
        },
      },
      { transaction, silent: true }
    );
    await emitLoadedRecordEvent({
      transaction,
      type: 'subscriptions.quota_exceeded',
      projectId: args.projectId,
      projectPublicId: args.projectPublicId,
      resourceType: 'subscription',
      resourceId: quota.subscription.publicId,
      load: () => {
        return readWrittenSubscription({ row, now: args.now, transaction });
      },
      facts: {
        quota: {
          metric: quota.metric,
          unit: quota.unit,
          per_key: quota.perKey,
          window: quota.window,
          limit: Number(quota.limit),
          mode: quota.mode,
          meter_type: quota.meterType,
        },
        window_key: args.windowKey,
        observed_value: args.observedValue,
        ...(args.key === undefined ? {} : { key: args.key }),
      },
      place: () => {
        return {};
      },
      timestamp: args.now.toISOString(),
    });
  });
};
