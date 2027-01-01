/**
 * An organization's quotas: written by an unrestricted credential only (the
 * route's gate), and reached by no project's credential.
 */
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { insertUniqueQuota } from './quotaCreation';
import { resolveOnUnpriced } from './quotaPricingPosture';
import { storedSelectors } from './quotaProviderSelector';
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
  perKey?: unknown;
  countSearches?: unknown;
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
    perKey: args.perKey,
    countSearches: args.countSearches,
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
  const quota = await insertUniqueQuota({
    identity: { organizationId: organization.id as number },
    values: {
      scope: 'organization',
      scopeRef: organization.publicId,
      metric: args.metric,
      unit: null,
      perKey: false,
      countSearches: args.countSearches === true,
      window: args.window,
      limit: String(Number(args.limit)),
      mode,
      onUnpriced:
        args.metric === 'cost_usd' ? resolveOnUnpriced(args.onUnpriced) : null,
      meterType: null,
      providerSystemTags,
      excludeProviderSystemTags,
    },
    conflictMessage:
      'A quota with the same metric, window and provider selector already exists for this organization.',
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
