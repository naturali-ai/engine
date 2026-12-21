/**
 * An organization's quotas: written by an unrestricted credential only (the
 * route's gate), and reached by no project's credential.
 */
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { resolveOnUnpriced } from './quotaPricingPosture';
import { findSameQuota, storedSelectors } from './quotaProviderSelector';
import { mapQuota, quotas } from './quotas';
import { validateQuotaShape } from './quotaShape';

const log = createDebug('naturali-engine:quotas');

/** Creates an organization's quota: it caps every project in it together. */
export const createOrganizationQuota = async (args: {
  organizationPublicId: unknown;
  metric: string;
  window: string;
  limit: unknown;
  mode?: string;
  onUnpriced?: string;
  providerSystemTags?: unknown;
  excludeProviderSystemTags?: unknown;
}): Promise<ReturnType<typeof mapQuota>> => {
  const mode = args.mode ?? 'enforce';
  log(
    'createOrganizationQuota: organization=%s metric=%s mode=%s',
    args.organizationPublicId,
    args.metric,
    mode
  );

  const shapeError = validateQuotaShape({
    scope: 'organization',
    metric: args.metric,
    window: args.window,
    mode,
    limit: args.limit,
    onUnpriced: args.onUnpriced,
    providerSystemTags: args.providerSystemTags,
    excludeProviderSystemTags: args.excludeProviderSystemTags,
  });
  if (shapeError) {
    throw new DomainError('VALIDATION_FAILED', shapeError);
  }

  const organization =
    typeof args.organizationPublicId === 'string'
      ? await db.Organization.findOne({
          where: { publicId: args.organizationPublicId },
          attributes: ['id', 'publicId'],
        })
      : null;
  if (!organization) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'scope_ref must name an organization for scope "organization".'
    );
  }

  const { providerSystemTags, excludeProviderSystemTags } =
    storedSelectors(args);
  const existing = await findSameQuota({
    where: {
      organizationId: organization.id,
      metric: args.metric,
      window: args.window,
    },
    providerSystemTags,
    excludeProviderSystemTags,
  });
  if (existing) {
    throw new DomainError(
      'QUOTA_CONFLICT',
      'A quota with the same metric, window and provider selector already exists for this organization.'
    );
  }

  const quota = await db.Quota.create({
    projectId: null,
    organizationId: organization.id,
    scope: 'organization',
    scopeRef: organization.publicId,
    metric: args.metric,
    window: args.window,
    limit: String(Number(args.limit)),
    mode,
    onUnpriced:
      args.metric === 'cost_usd' ? resolveOnUnpriced(args.onUnpriced) : null,
    meterType: null,
    providerSystemTags,
    excludeProviderSystemTags,
  });

  log('createOrganizationQuota: created id=%s', quota.publicId);
  return mapQuota(await quotas.reload(quota), null);
};

/** Whether `id` names an organization's quota. */
export const isOrganizationQuota = async (args: {
  id: string;
}): Promise<boolean> => {
  const quota = await db.Quota.findOne({
    where: { publicId: args.id, scope: 'organization' },
    attributes: ['id'],
  });
  return quota !== null;
};
