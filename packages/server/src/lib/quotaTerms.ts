import type { db } from '../db';

export type QuotaRow = InstanceType<(typeof db)['Quota']>;

/** What a quota measures and caps, whoever states it. */
export type QuotaTerms = Pick<
  QuotaRow,
  | 'projectId'
  | 'organizationId'
  | 'scope'
  | 'scopeRef'
  | 'metric'
  | 'unit'
  | 'perKey'
  | 'window'
  | 'limit'
  | 'mode'
  | 'onUnpriced'
  | 'meterType'
  | 'providerSystemTags'
  | 'excludeProviderSystemTags'
>;

/** A quota of a plan, over the one subscriber its subscription names. */
export type SubscriptionQuota = QuotaTerms & {
  projectId: number;
  subscription: { id: number; publicId: string; planPublicId: string };
};

/** Every quota an enforcement point holds a call to. */
export type HeldQuota = QuotaRow | SubscriptionQuota;

export const isSubscriptionQuota = (
  quota: HeldQuota
): quota is SubscriptionQuota => {
  return 'subscription' in quota;
};

/**
 * Whether the quota counts only what its actor does outside any group: a
 * call in a group is under the group's subscription, never its member's.
 */
export const countsOutsideGroups = (quota: HeldQuota): boolean => {
  return isSubscriptionQuota(quota) && quota.scope === 'actor';
};
