import type { CallSubject } from './callSubject';
import type { Transaction } from './dbTransaction';
import { planQuotaIdentity } from './planShape';
import type { QuotaMetric } from './quotaShape';
import type { SubscriptionQuota } from './quotaTerms';
import { subscriptionTermsOf } from './subscriptionState';

/**
 * The quotas of the plan the call's payer subscribes to, for these metrics:
 * its group's when it acts in one, else its actor's.
 */
export const subscriptionQuotasOf = async (args: {
  subject: CallSubject;
  metrics: readonly QuotaMetric[];
  now: Date;
  transaction?: Transaction;
}): Promise<SubscriptionQuota[]> => {
  const { subject, now, transaction } = args;
  const terms = await subscriptionTermsOf({
    parties: {
      actorId: subject.actor?.publicId ?? null,
      actorGroupId: subject.actorGroupPublicId,
    },
    now,
    transaction,
  });
  if (!terms) return [];
  const { id, publicId, planPublicId, projectId, subscriber } = terms;
  const metrics: readonly string[] = args.metrics;
  return terms.quotas
    .filter((quota) => {
      return metrics.includes(quota.metric);
    })
    .map((quota) => {
      return {
        projectId,
        organizationId: null,
        scope: subscriber.type,
        scopeRef: subscriber.publicId,
        metric: quota.metric,
        unit: quota.unit,
        window: quota.window,
        limit: String(quota.limit),
        mode: quota.mode,
        onUnpriced: quota.on_unpriced,
        meterType: quota.meter_type,
        providerSystemTags: null,
        excludeProviderSystemTags: null,
        subscription: { id, publicId, planPublicId },
      };
    });
};

/** Which of a plan's quotas it is, by what no two of one state share. */
export const subscriptionQuotaKey = (quota: SubscriptionQuota): string => {
  return planQuotaIdentity({
    metric: quota.metric,
    unit: quota.unit,
    window: quota.window,
    meter_type: quota.meterType,
  });
};
