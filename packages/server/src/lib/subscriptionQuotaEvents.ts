import { db } from '../db';
import type { Transaction } from './dbTransaction';
import type { SubscriptionQuota } from './quotaTerms';
import { emitLoadedRecordEvent } from './recordEvents';
import { subscriptionQuotaKey } from './subscriptionQuotas';
import { readWrittenSubscription } from './subscriptions';

type FiredWindow = { quota: SubscriptionQuota; windowKey: string };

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
  const key = subscriptionQuotaKey(args.quota);
  return row?.firedQuotaWindows[key] === firedValue(args);
};

/** Forgets what the quota fired, so its next breach fires again. */
export const clearSubscriptionWindowFired = async (args: {
  quota: SubscriptionQuota;
  transaction: Transaction;
}): Promise<void> => {
  const { quota, transaction } = args;
  const row = await db.Subscription.findByPk(quota.subscription.id, {
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  const key = subscriptionQuotaKey(quota);
  if (!row || !(key in row.firedQuotaWindows)) return;
  const { [key]: _fired, ...firedQuotaWindows } = row.firedQuotaWindows;
  await row.update({ firedQuotaWindows }, { transaction, silent: true });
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
  const key = subscriptionQuotaKey(quota);
  await db.sequelize.transaction(async (transaction) => {
    const row = await db.Subscription.findByPk(quota.subscription.id, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!row || row.firedQuotaWindows[key] === firedValue(args)) return;
    await row.update(
      {
        firedQuotaWindows: {
          ...row.firedQuotaWindows,
          [key]: firedValue(args),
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
          window: quota.window,
          limit: Number(quota.limit),
          mode: quota.mode,
          meter_type: quota.meterType,
        },
        window_key: args.windowKey,
        observed_value: args.observedValue,
      },
      place: () => {
        return {};
      },
      timestamp: args.now.toISOString(),
    });
  });
};
