/**
 * The one insert of a quota: the identity check and the insert share one
 * transaction holding its owner's advisory lock, so of concurrent creates of
 * one quota one inserts and the rest answer `QUOTA_CONFLICT`.
 */
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { lockForTransaction } from './advisoryLocks';
import type { Transaction } from './dbTransaction';
import {
  canonicalSelector,
  type ProviderTagSelector,
} from './quotaProviderSelector';

const log = createDebug('naturali-engine:quotas');

type QuotaInstance = InstanceType<(typeof db)['Quota']>;

/**
 * Who holds the quota, and what else identifies it. A project's quota is one
 * per (scope, scope_ref, metric, unit, per_key, window, meter_type, provider
 * selector);
 * an organization's one per (metric, window, provider selector).
 */
export type QuotaIdentity =
  | {
      projectId: number;
      scope: string;
      scopeRef: string | null;
      meterType: string | null;
    }
  | { organizationId: number };

export type QuotaRowValues = {
  scope: string;
  scopeRef: string | null;
  metric: string;
  unit: string | null;
  perKey: boolean;
  countSearches: boolean;
  window: string;
  limit: string;
  mode: string;
  onUnpriced: string | null;
  meterType: string | null;
  providerSystemTags: ProviderTagSelector | null;
  excludeProviderSystemTags: ProviderTagSelector | null;
};

const findSameQuota = async (args: {
  where: Record<string, unknown>;
  values: QuotaRowValues;
  transaction: Transaction;
}): Promise<QuotaInstance | null> => {
  const candidates = await db.Quota.findAll({
    where: args.where,
    attributes: ['id', 'providerSystemTags', 'excludeProviderSystemTags'],
    transaction: args.transaction,
  });
  return (
    candidates.find((quota) => {
      return (
        canonicalSelector(quota.providerSystemTags) ===
          canonicalSelector(args.values.providerSystemTags) &&
        canonicalSelector(quota.excludeProviderSystemTags) ===
          canonicalSelector(args.values.excludeProviderSystemTags)
      );
    }) ?? null
  );
};

/** Inserts the quota unless one with its identity exists; throws `QUOTA_CONFLICT` then. */
export const insertUniqueQuota = async (args: {
  identity: QuotaIdentity;
  values: QuotaRowValues;
  conflictMessage: string;
}): Promise<QuotaInstance> => {
  const { identity, values } = args;
  const owner =
    'organizationId' in identity
      ? {
          namespace: 'organizationQuotaIdentity' as const,
          id: identity.organizationId,
          where: { organizationId: identity.organizationId },
          columns: { projectId: null, organizationId: identity.organizationId },
        }
      : {
          namespace: 'projectQuotaIdentity' as const,
          id: identity.projectId,
          where: {
            projectId: identity.projectId,
            scope: identity.scope,
            scopeRef: identity.scopeRef,
            meterType: identity.meterType,
          },
          columns: { projectId: identity.projectId },
        };

  return db.sequelize.transaction(async (transaction) => {
    await lockForTransaction({
      sequelize: db.sequelize,
      transaction,
      namespace: owner.namespace,
      id: owner.id,
    });
    const existing = await findSameQuota({
      where: {
        ...owner.where,
        metric: values.metric,
        unit: values.unit,
        perKey: values.perKey,
        window: values.window,
      },
      values,
      transaction,
    });
    if (existing) {
      throw new DomainError('QUOTA_CONFLICT', args.conflictMessage);
    }
    const quota = await db.Quota.create(
      { ...values, ...owner.columns },
      { transaction }
    );
    log('insertUniqueQuota: created id=%s', quota.publicId);
    return quota;
  });
};
